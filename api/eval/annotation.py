"""AI アノテーションと人手の正解の一致度を測る（docs/PHASE2_DESIGN.md §5）。

正解（人手）と予測（AI）は、どちらも `panels_<作品名>` シートを書き出した
CSV/TSV を想定する。列は見出しの名前で読み、コマは `panel_id` で突き合わせる
（行番号・列位置では識別しない。CLAUDE.md）。

設計判断の詳細（シーン単位で数える理由、欠損・体系外の扱い）は
docs/EVALUATION.md にまとめている。ここでは LLM を呼ばず、外部ライブラリも
使わない。κ は数式どおりに自前で計算する。
"""

import csv
import io
import unicodedata
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path

from api.annotator.taxonomy import Taxonomy

PANEL_ID = "panel_id"
SCENE = "シーン"
VOLUME = "巻数"
TITLE = "タイトル"
WORK = "作品"
CHECKED = "確認済"
DELETED = "deleted"

UNITS = ("scene", "panel")

# スプレッドシートのチェックボックスは TRUE/FALSE で書き出される
_TRUTHY = {"TRUE", "1", "YES"}


@dataclass(frozen=True)
class FieldSpec:
    """評価対象の項目の性質。

    Attributes:
        name: 列見出し。
        kappa: Cohen's κ を出すか（閉じた分類だけ意味がある）。
        empty_is_value: 空を「無し」という正当な答えとみなすか（目的語）。
        vocabulary: カテゴリ体系で検証する語彙（"mid" / "sub" / None）。
        person: 人物名か（別名の名寄せを適用する）。
    """

    name: str
    kappa: bool = False
    empty_is_value: bool = False
    vocabulary: str | None = None
    person: bool = False


FIELD_SPECS: dict[str, FieldSpec] = {
    spec.name: spec
    for spec in (
        FieldSpec("中カテゴリ", kappa=True, vocabulary="mid"),
        FieldSpec("小カテゴリ", kappa=True, vocabulary="sub"),
        FieldSpec("主語", person=True),
        FieldSpec("目的語", empty_is_value=True, person=True),
    )
}
DEFAULT_FIELDS = tuple(FIELD_SPECS)


@dataclass
class FieldResult:
    """1項目の評価結果。

    Attributes:
        n: 比較した単位（シーンまたはコマ）の数。
        agree: 一致した数。
        accuracy: 一致率。比較対象が無ければ None。
        kappa: Cohen's κ。対象外の項目・計算できない場合は None。
        gold_missing: 正解が空で比較から外した数。
        pred_missing: 予測が空だった数（不一致として数える）。
        gold_out_of_taxonomy: 正解が体系外で比較から外した数。体系未指定なら None。
        pred_out_of_taxonomy: 予測が体系外だった数（不一致）。体系未指定なら None。
        gold_inconsistent: 正解の値がシーン内でばらついていた数。
        pred_inconsistent: 予測の値がシーン内でばらついていた数。
    """

    n: int = 0
    agree: int = 0
    accuracy: float | None = None
    kappa: float | None = None
    gold_missing: int = 0
    pred_missing: int = 0
    gold_out_of_taxonomy: int | None = None
    pred_out_of_taxonomy: int | None = None
    gold_inconsistent: int = 0
    pred_inconsistent: int = 0


@dataclass
class EvalReport:
    """評価全体の結果。

    Attributes:
        unit: 数える単位（"scene" / "panel"）。
        counts: 入力の件数と、除外・不整合の件数。
        fields: 項目名 → 評価結果。
    """

    unit: str
    counts: dict[str, int | None] = field(default_factory=dict)
    fields: dict[str, FieldResult] = field(default_factory=dict)

    def to_dict(self) -> dict:
        """JSON に書き出せる辞書にする。"""
        return {
            "unit": self.unit,
            "counts": dict(self.counts),
            "fields": {name: asdict(result) for name, result in self.fields.items()},
        }


# ---------------------------------------------------------------------------
# 指標
# ---------------------------------------------------------------------------


def agreement_rate(gold: Sequence[str], pred: Sequence[str]) -> float | None:
    """完全一致率を返す。

    Args:
        gold: 正解のラベル列。
        pred: 予測のラベル列（gold と同じ長さ）。

    Returns:
        一致率。空なら None。

    Raises:
        ValueError: 長さが違う場合。
    """
    _check_same_length(gold, pred)
    if not gold:
        return None
    return sum(g == p for g, p in zip(gold, pred)) / len(gold)


def cohen_kappa(gold: Sequence[str], pred: Sequence[str]) -> float | None:
    """Cohen's κ を返す。

    κ = (po - pe) / (1 - pe)。po は観測一致率、pe は両者のラベル分布から
    期待される偶然一致率。

    Args:
        gold: 正解のラベル列。
        pred: 予測のラベル列（gold と同じ長さ）。

    Returns:
        κ。空、または両者が同じ1種類のラベルしか使わず pe = 1 になる場合は
        None（分母が 0 で定義できない。1 と言い切ると「何を答えても一致する」
        状況を高精度と取り違える）。

    Raises:
        ValueError: 長さが違う場合。
    """
    _check_same_length(gold, pred)
    total = len(gold)
    if total == 0:
        return None

    observed = sum(g == p for g, p in zip(gold, pred)) / total
    gold_counts = Counter(gold)
    pred_counts = Counter(pred)
    expected = sum(
        gold_counts[label] * pred_counts[label] for label in gold_counts
    ) / (total * total)

    if expected >= 1.0:
        return None
    return (observed - expected) / (1.0 - expected)


def _check_same_length(gold: Sequence[str], pred: Sequence[str]) -> None:
    if len(gold) != len(pred):
        raise ValueError(f"長さが違います（正解 {len(gold)} 件 / 予測 {len(pred)} 件）")


# ---------------------------------------------------------------------------
# 入力
# ---------------------------------------------------------------------------


def parse_table(text: str, delimiter: str) -> list[dict[str, str]]:
    """CSV/TSV の文字列を「見出し → 値」の行に変換する。

    Args:
        text: 1行目が見出しの表。先頭の BOM は取り除く。
        delimiter: 区切り文字（"," か "\\t"）。

    Returns:
        行の一覧。値の欠けたセルは空文字にする。
    """
    reader = csv.reader(io.StringIO(text.lstrip("﻿")), delimiter=delimiter)
    try:
        header = [name.strip() for name in next(reader)]
    except StopIteration:
        return []

    table: list[dict[str, str]] = []
    for cells in reader:
        if not any(cell.strip() for cell in cells):
            continue
        padded = [*cells, *[""] * (len(header) - len(cells))]
        table.append(dict(zip(header, padded)))
    return table


def read_table(path: Path | str, delimiter: str | None = None) -> list[dict[str, str]]:
    """CSV/TSV ファイルを読む。

    Args:
        path: ファイルのパス。
        delimiter: 区切り文字。省略時は拡張子 .tsv / .tab ならタブ、他はカンマ。

    Returns:
        行の一覧（見出し → 値）。
    """
    path = Path(path)
    if delimiter is None:
        delimiter = "\t" if path.suffix.lower() in {".tsv", ".tab"} else ","
    return parse_table(path.read_text(encoding="utf-8-sig"), delimiter=delimiter)


SCENE_PANELS_COLUMN = "panel_ids"


def expand_scene_rows(rows: Sequence[Mapping[str, str]]) -> list[dict[str, str]]:
    """正解の入力シート（シーンごとに1行）を、コマごとの行に広げる。

    GAS の「正解の入力シートを作る」で作ったシートは、シーンのコマを
    `panel_ids` 列に「,」区切りで持つ。評価と検査は panel_id で突き合わせる
    ので、シーンの値を各コマの行に写す。`panel_id` 列がある表（panels
    シートの書き出し）は、そのまま返す。

    Args:
        rows: 読み込んだ行。

    Returns:
        コマごとの行。コマの無いシーンは落とす。
    """
    if not rows or "panel_id" in rows[0] or SCENE_PANELS_COLUMN not in rows[0]:
        return [dict(row) for row in rows]

    expanded: list[dict[str, str]] = []
    for row in rows:
        panel_ids = [
            panel_id.strip()
            for panel_id in str(row.get(SCENE_PANELS_COLUMN) or "").split(",")
            if panel_id.strip()
        ]
        for panel_id in panel_ids:
            expanded.append({**row, "panel_id": panel_id})
    return expanded


def read_gold_table(path: Path | str, delimiter: str | None = None) -> list[dict[str, str]]:
    """正解のファイルを読む。正解の入力シートの書き出しなら、コマごとに広げる。

    Args:
        path: ファイルのパス。
        delimiter: 区切り文字（read_table と同じ）。

    Returns:
        コマごとの行。
    """
    return expand_scene_rows(read_table(path, delimiter=delimiter))


# ---------------------------------------------------------------------------
# 評価
# ---------------------------------------------------------------------------


def evaluate(
    gold_rows: Sequence[Mapping[str, str]],
    pred_rows: Sequence[Mapping[str, str]],
    *,
    unit: str = "scene",
    fields: Iterable[str] = DEFAULT_FIELDS,
    taxonomy: Taxonomy | None = None,
    require_checked: bool = True,
    aliases: Mapping[str, str] | None = None,
) -> EvalReport:
    """正解と予測を panel_id で突き合わせ、項目ごとの一致度を計算する。

    Args:
        gold_rows: 人手の正解（panels シートの行）。
        pred_rows: AI の出力（同じ見出しを持つ行）。
        unit: "scene"（既定。シーンを1件として数える）か "panel"。
        fields: 評価する項目名。
        taxonomy: カテゴリ体系。渡すと体系外の値を検出する。
        require_checked: True なら正解は `確認済 = TRUE` の行だけを使う。
        aliases: 人物名の別名 → 正式名（名寄せ）。

    Returns:
        評価結果。

    Raises:
        ValueError: 単位・項目名が不正、または必要な列が無い場合。
    """
    if unit not in UNITS:
        raise ValueError(f"単位は {' / '.join(UNITS)} のどれかです: {unit!r}")
    specs = [_spec_of(name) for name in fields]
    field_names = [spec.name for spec in specs]

    gold_required = [PANEL_ID, *field_names]
    if require_checked:
        gold_required.append(CHECKED)
    if unit == "scene":
        gold_required.append(SCENE)
    _require_columns(gold_rows, gold_required, "正解")
    _require_columns(pred_rows, [PANEL_ID, *field_names], "予測")

    normalized_aliases = {_normalize(k): _normalize(v) for k, v in (aliases or {}).items()}

    counts: dict[str, int | None] = {
        "gold_rows": len(gold_rows),
        "pred_rows": len(pred_rows),
    }
    gold = _index_rows(gold_rows, counts, "gold", require_checked=require_checked)
    pred = _index_rows(pred_rows, counts, "pred", require_checked=False)

    matched_ids = [panel_id for panel_id in gold if panel_id in pred]
    counts["matched_panels"] = len(matched_ids)
    counts["gold_only_panels"] = len(gold) - len(matched_ids)
    counts["pred_only_panels"] = sum(1 for panel_id in pred if panel_id not in gold)

    units = _build_units(gold, pred, unit, counts)
    counts["units"] = len(units)

    report = EvalReport(unit=unit, counts=counts)
    for spec in specs:
        report.fields[spec.name] = _evaluate_field(
            spec, units, taxonomy, normalized_aliases
        )

    counts["pred_invalid_pair"] = (
        _count_invalid_pairs(units, taxonomy) if taxonomy is not None else None
    )
    return report


def _spec_of(name: str) -> FieldSpec:
    if name not in FIELD_SPECS:
        raise ValueError(f"評価できない項目です: {name!r}（{' / '.join(FIELD_SPECS)}）")
    return FIELD_SPECS[name]


def _require_columns(
    rows: Sequence[Mapping[str, str]], required: Sequence[str], side: str
) -> None:
    if not rows:
        raise ValueError(f"{side}のデータが空です")
    present = set().union(*(row.keys() for row in rows))
    missing = [name for name in required if name not in present]
    if missing:
        raise ValueError(f"{side}に必要な列がありません: {', '.join(missing)}")


def _index_rows(
    rows: Sequence[Mapping[str, str]],
    counts: dict[str, int | None],
    side: str,
    *,
    require_checked: bool,
) -> dict[str, Mapping[str, str]]:
    """使える行を panel_id で引けるようにし、除外した件数を counts に記録する。

    同じ panel_id が2度出たら、最初の行を使い残りは重複として数える。
    """
    missing_id = deleted = unchecked = duplicates = 0
    indexed: dict[str, Mapping[str, str]] = {}
    for row in rows:
        panel_id = _normalize(row.get(PANEL_ID, ""))
        if not panel_id:
            missing_id += 1
            continue
        if _is_true(row.get(DELETED, "")):
            deleted += 1
            continue
        if require_checked and not _is_true(row.get(CHECKED, "")):
            unchecked += 1
            continue
        if panel_id in indexed:
            duplicates += 1
            continue
        indexed[panel_id] = row

    counts[f"{side}_missing_panel_id"] = missing_id
    counts[f"{side}_deleted"] = deleted
    if side == "gold":
        counts["gold_unchecked"] = unchecked
    counts[f"{side}_duplicate_panel_ids"] = duplicates
    return indexed


# 1単位 = 正解の行と予測の行の組の一覧（コマ単位なら1組、シーン単位なら複数組）
_Unit = list[tuple[Mapping[str, str], Mapping[str, str]]]


def _build_units(
    gold: Mapping[str, Mapping[str, str]],
    pred: Mapping[str, Mapping[str, str]],
    unit: str,
    counts: dict[str, int | None],
) -> list[_Unit]:
    if unit == "panel":
        counts["gold_without_scene"] = None
        counts["units_without_prediction"] = counts["gold_only_panels"]
        return [[(row, pred[panel_id])] for panel_id, row in gold.items() if panel_id in pred]

    # シーン番号は話ごとに 1 から振り直す（README「シーンの単位と番号」）。
    # 同じ巻の第1話シーン1と第2話シーン1を混ぜないよう、話（タイトル）まで
    # 含めた（作品, 巻数, タイトル, シーン）の4つ揃いでシーンを識別する
    scenes: dict[tuple[str, str, str, str], _Unit] = {}
    without_scene = 0
    for panel_id, row in gold.items():
        scene = _normalize(row.get(SCENE, ""))
        if not scene:
            without_scene += 1
            continue
        key = (
            _normalize(row.get(WORK, "")),
            _normalize(row.get(VOLUME, "")),
            _normalize(row.get(TITLE, "")),
            scene,
        )
        members = scenes.setdefault(key, [])
        if panel_id in pred:
            members.append((row, pred[panel_id]))

    counts["gold_without_scene"] = without_scene
    counts["units_without_prediction"] = sum(1 for members in scenes.values() if not members)
    return [members for members in scenes.values() if members]


def _evaluate_field(
    spec: FieldSpec,
    units: Sequence[_Unit],
    taxonomy: Taxonomy | None,
    aliases: Mapping[str, str],
) -> FieldResult:
    vocabulary = _vocabulary(spec, taxonomy)
    result = FieldResult()
    if vocabulary is not None:
        result.gold_out_of_taxonomy = 0
        result.pred_out_of_taxonomy = 0

    gold_labels: list[str] = []
    pred_labels: list[str] = []
    for members in units:
        gold_values = [_value(spec, g, aliases) for g, _ in members]
        pred_values = [_value(spec, p, aliases) for _, p in members]

        if not spec.empty_is_value:
            gold_values = [value for value in gold_values if value]
        if not gold_values:
            result.gold_missing += 1
            continue
        if len(set(gold_values)) > 1:
            result.gold_inconsistent += 1
        gold_label = _majority(gold_values)
        if vocabulary is not None and gold_label not in vocabulary:
            # 正解が体系外なら何と比べても意味が無い。比較から外す
            result.gold_out_of_taxonomy += 1
            continue

        if len(set(pred_values)) > 1:
            result.pred_inconsistent += 1
        filled = pred_values if spec.empty_is_value else [v for v in pred_values if v]
        pred_label = _majority(filled) if filled else ""
        if not pred_label and not spec.empty_is_value:
            result.pred_missing += 1
        elif vocabulary is not None and pred_label not in vocabulary:
            result.pred_out_of_taxonomy += 1

        gold_labels.append(gold_label)
        pred_labels.append(pred_label)

    result.n = len(gold_labels)
    result.agree = sum(g == p for g, p in zip(gold_labels, pred_labels))
    result.accuracy = agreement_rate(gold_labels, pred_labels)
    result.kappa = cohen_kappa(gold_labels, pred_labels) if spec.kappa else None
    return result


def _count_invalid_pairs(units: Sequence[_Unit], taxonomy: Taxonomy) -> int:
    """予測の中カテゴリと小カテゴリの親子関係が食い違う単位を数える。"""
    mid_names = {_normalize(m) for m in taxonomy.mid_categories}
    sub_names = {_normalize(s) for s in taxonomy.sub_categories}
    invalid = 0
    for members in units:
        mids = [_normalize(p.get("中カテゴリ", "")) for _, p in members]
        subs = [_normalize(p.get("小カテゴリ", "")) for _, p in members]
        mids = [m for m in mids if m]
        subs = [s for s in subs if s]
        if not mids or not subs:
            continue
        mid, sub = _majority(mids), _majority(subs)
        # 片方が体系外なら、それは体系外として別に数えている
        if mid in mid_names and sub in sub_names and not taxonomy.is_valid_pair(mid, sub):
            invalid += 1
    return invalid


def _vocabulary(spec: FieldSpec, taxonomy: Taxonomy | None) -> set[str] | None:
    if taxonomy is None or spec.vocabulary is None:
        return None
    names = taxonomy.mid_categories if spec.vocabulary == "mid" else taxonomy.sub_categories
    return {_normalize(name) for name in names}


def _value(spec: FieldSpec, row: Mapping[str, str], aliases: Mapping[str, str]) -> str:
    value = _normalize(row.get(spec.name, ""))
    if spec.person:
        value = aliases.get(value, value)
    return value


def _majority(values: Sequence[str]) -> str:
    """最頻値を返す。同数なら文字列順で先の値（行の並び順に依存させない）。"""
    counter = Counter(values)
    return min(counter, key=lambda value: (-counter[value], value))


def _normalize(value: str | None) -> str:
    """全角・半角の揺れと前後の空白を取り除く（NFKC）。"""
    return unicodedata.normalize("NFKC", value or "").strip()


def _is_true(value: str | None) -> bool:
    return _normalize(value).upper() in _TRUTHY


# ---------------------------------------------------------------------------
# 表示
# ---------------------------------------------------------------------------

_COUNT_LABELS = {
    "gold_rows": "正解の行数",
    "pred_rows": "予測の行数",
    "gold_missing_panel_id": "正解: panel_id が空",
    "gold_deleted": "正解: 論理削除済み",
    "gold_unchecked": "正解: 未確認（確認済 ≠ TRUE）",
    "gold_duplicate_panel_ids": "正解: panel_id の重複",
    "pred_missing_panel_id": "予測: panel_id が空",
    "pred_deleted": "予測: 論理削除済み",
    "pred_duplicate_panel_ids": "予測: panel_id の重複",
    "matched_panels": "突き合わせできたコマ",
    "gold_only_panels": "正解にだけあるコマ",
    "pred_only_panels": "予測にだけあるコマ",
    "gold_without_scene": "正解: シーン番号が空",
    "units": "評価した単位の数",
    "units_without_prediction": "予測が1コマも無い単位",
    "pred_invalid_pair": "予測: 中/小カテゴリの親子不整合",
}

_COLUMNS = (
    ("項目", None),
    ("件数", "n"),
    ("一致", "agree"),
    ("一致率", "accuracy"),
    ("κ", "kappa"),
    ("正解空", "gold_missing"),
    ("予測空", "pred_missing"),
    ("正解体系外", "gold_out_of_taxonomy"),
    ("予測体系外", "pred_out_of_taxonomy"),
    ("正解ばらつき", "gold_inconsistent"),
    ("予測ばらつき", "pred_inconsistent"),
)


def format_report(report: EvalReport) -> str:
    """人が読むための表にする。

    Args:
        report: 評価結果。

    Returns:
        複数行の文字列。値が無いところは「-」。
    """
    unit_label = "シーン" if report.unit == "scene" else "コマ"
    lines = [f"評価単位: {unit_label}", ""]

    label_width = max(_display_width(label) for label in _COUNT_LABELS.values())
    for key, label in _COUNT_LABELS.items():
        if key in report.counts:
            lines.append(f"  {_pad(label, label_width)}  {_format_cell(report.counts[key])}")
    lines.append("")

    table = [[header for header, _ in _COLUMNS]]
    for name, result in report.fields.items():
        values = asdict(result)
        table.append(
            [name, *(_format_cell(values[attr]) for _, attr in _COLUMNS[1:])]
        )
    widths = [max(_display_width(row[i]) for row in table) for i in range(len(_COLUMNS))]
    for index, row in enumerate(table):
        cells = [_pad(row[0], widths[0])]
        cells += [_pad(cell, width, right=True) for cell, width in zip(row[1:], widths[1:])]
        lines.append("  ".join(cells).rstrip())
        if index == 0:
            lines.append("  ".join("-" * width for width in widths))
    return "\n".join(lines)


def _format_cell(value: object) -> str:
    if value is None:
        return "-"
    if isinstance(value, float):
        return f"{value:.3f}"
    return str(value)


def _display_width(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in text)


def _pad(text: str, width: int, *, right: bool = False) -> str:
    space = " " * (width - _display_width(text))
    return space + text if right else text + space
