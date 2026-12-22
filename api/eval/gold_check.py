"""評価セット（人手の正解）を、測る前に検査する（docs/EVALUATION.md）。

分析者から届いた正解の CSV に足りないものがあると、測ってから気づき、
往復が増える。そこで、正解だけを読んで問題を一度に洗い出す。

- error: このままでは測れない（必要な列が無い・確認済が0行・体系外の語・親子の食い違い）
- warning: 測れるが、結果の読み方に気をつけたい（シーンが少ない・空欄・ばらつきなど）

確認済でない行と論理削除した行は正解として使わないので、検査しない。
"""

from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field

from api.annotator.taxonomy import Taxonomy
from api.eval.annotation import (
    CHECKED,
    DELETED,
    PANEL_ID,
    SCENE,
    TITLE,
    VOLUME,
    WORK,
    _is_true,
    _normalize,
)

MID = "中カテゴリ"
SUB = "小カテゴリ"
SUBJECT = "主語"

REQUIRED_COLUMNS = (PANEL_ID, CHECKED, SCENE, SUBJECT, MID, SUB)
# 空のまま確認済にすると正解にならない項目（目的語は「無し」が正当な答え）
NON_EMPTY_FIELDS = (SUBJECT, MID, SUB)
# シーン内で同じ値であるべき項目（シーン単位の項目。CLAUDE.md）
SCENE_FIELDS = (SUBJECT, MID, SUB, "目的語")

DEFAULT_MIN_SCENES = 30
# 例として挙げる値・シーンの数の上限（長くなりすぎないように）
_EXAMPLES = 5


@dataclass(frozen=True)
class Issue:
    """検査で見つかった問題。

    Attributes:
        level: "error"（測れない）か "warning"（測れるが注意）。
        code: 問題の種類（テスト・機械処理用）。
        message: 分析者向けの説明と直し方。
    """

    level: str
    code: str
    message: str


@dataclass
class GoldCheck:
    """検査の結果。

    Attributes:
        checked_rows: 正解として使う行（確認済・未削除）の数。
        scenes: 正解として使うシーンの数（作品・巻数・タイトル・シーンの組）。
        episodes: 正解を含む話の数。
        min_scenes: 目安としたシーン数。
        issues: 見つかった問題。
    """

    checked_rows: int = 0
    scenes: int = 0
    episodes: int = 0
    min_scenes: int = DEFAULT_MIN_SCENES
    issues: list[Issue] = field(default_factory=list)

    @property
    def ready(self) -> bool:
        """error が無ければ測れる。"""
        return not any(issue.level == "error" for issue in self.issues)

    def _add(self, level: str, code: str, message: str) -> None:
        self.issues.append(Issue(level, code, message))


def check_gold(
    rows: Sequence[Mapping[str, str]],
    *,
    taxonomy: Taxonomy | None = None,
    min_scenes: int = DEFAULT_MIN_SCENES,
) -> GoldCheck:
    """正解の行を検査する。

    Args:
        rows: `panels_<作品名>` シートを書き出した行（見出し → 値）。
        taxonomy: カテゴリ体系。渡すと体系外の語と親子の食い違いを調べる。
        min_scenes: 目安のシーン数。下回ると warning（κ が大きく揺れるため）。

    Returns:
        検査の結果。`ready` が True なら eval_annotation で測れる。
    """
    result = GoldCheck(min_scenes=min_scenes)
    present = set().union(*(row.keys() for row in rows)) if rows else set()
    missing = [name for name in REQUIRED_COLUMNS if name not in present]
    if missing:
        result._add(
            "error", "missing_columns",
            f"必要な列がありません: {', '.join(missing)}。"
            "panels_<作品名> シートを、列を消さずにそのまま書き出してください",
        )
        return result
    if TITLE not in present:
        result._add(
            "warning", "missing_title",
            "タイトル（話）の列がありません。シーン番号は話ごとに振り直すため、"
            "別の話のシーンが1つにまとめられます",
        )

    checked = _checked_rows(rows, result)
    result.checked_rows = len(checked)
    if not checked:
        result._add(
            "error", "no_checked_rows",
            "確認済にチェックの入った行がありません。正解として確かめた行の「確認済」に"
            "チェックを入れてから書き出してください",
        )
        return result

    scenes = _group_scenes(checked, result)
    result.scenes = len(scenes)
    result.episodes = len({key[:3] for key in scenes})

    if taxonomy is None:
        result._add(
            "warning", "no_taxonomy",
            "--taxonomy を渡していないので、カテゴリが体系にある語かを調べていません",
        )
    else:
        _check_taxonomy(checked, taxonomy, result)
    _check_scenes(scenes, result)

    if result.scenes < min_scenes:
        result._add(
            "warning", "too_few_scenes",
            f"確認済のシーンが {result.scenes} 個です（目安は {min_scenes} 個以上）。"
            "少ないと κ が大きく揺れます",
        )
    return result


def _checked_rows(
    rows: Sequence[Mapping[str, str]], result: GoldCheck
) -> list[Mapping[str, str]]:
    """確認済・未削除の行を返し、panel_id の重複を知らせる。"""
    checked = [
        row for row in rows
        if _is_true(row.get(CHECKED)) and not _is_true(row.get(DELETED))
    ]
    counts = Counter(_normalize(row.get(PANEL_ID)) for row in checked)
    duplicated = sorted(pid for pid, n in counts.items() if pid and n > 1)
    if duplicated:
        result._add(
            "warning", "duplicate_panel_id",
            f"同じ panel_id の行が複数あります（{_examples(duplicated)}）。"
            "測るときは最初の行だけを使います。二重取込なら「データを整える」で直せます",
        )
    return checked


def _group_scenes(
    checked: Sequence[Mapping[str, str]], result: GoldCheck
) -> dict[tuple[str, str, str, str], list[Mapping[str, str]]]:
    """（作品, 巻数, タイトル, シーン）でまとめる。シーンが空の行は知らせて外す。"""
    scenes: dict[tuple[str, str, str, str], list[Mapping[str, str]]] = defaultdict(list)
    without_scene = 0
    for row in checked:
        scene = _normalize(row.get(SCENE))
        if not scene:
            without_scene += 1
            continue
        key = (
            _normalize(row.get(WORK)),
            _normalize(row.get(VOLUME)),
            _normalize(row.get(TITLE)),
            scene,
        )
        scenes[key].append(row)
    if without_scene:
        result._add(
            "warning", "missing_scene",
            f"シーン番号が空の確認済の行が {without_scene} 行あります。シーン単位の測定から外れます",
        )
    return scenes


def _check_taxonomy(
    checked: Sequence[Mapping[str, str]], taxonomy: Taxonomy, result: GoldCheck
) -> None:
    mids = {_normalize(name) for name in taxonomy.mid_categories}
    subs = {_normalize(name) for name in taxonomy.sub_categories}
    bad_mid: Counter[str] = Counter()
    bad_sub: Counter[str] = Counter()
    bad_pair: Counter[str] = Counter()
    for row in checked:
        mid, sub = _normalize(row.get(MID)), _normalize(row.get(SUB))
        if mid and mid not in mids:
            bad_mid[mid] += 1
        if sub and sub not in subs:
            bad_sub[sub] += 1
        if mid in mids and sub in subs and not taxonomy.is_valid_pair(mid, sub):
            bad_pair[f"{mid} / {sub}"] += 1

    if bad_mid:
        result._add(
            "error", "out_of_taxonomy_mid",
            f"体系に無い中カテゴリがあります: {_counted(bad_mid)}。_categories シートの語に直してください",
        )
    if bad_sub:
        result._add(
            "error", "out_of_taxonomy_sub",
            f"体系に無い小カテゴリがあります: {_counted(bad_sub)}。_categories シートの語に直してください",
        )
    if bad_pair:
        result._add(
            "error", "invalid_pair",
            f"中カテゴリと小カテゴリの組み合わせが体系と合いません: {_counted(bad_pair)}",
        )


def _check_scenes(
    scenes: Mapping[tuple[str, str, str, str], Sequence[Mapping[str, str]]],
    result: GoldCheck,
) -> None:
    empty: dict[str, list[str]] = defaultdict(list)
    inconsistent: list[str] = []
    for key, members in scenes.items():
        label = _scene_label(key)
        for name in NON_EMPTY_FIELDS:
            if not any(_normalize(row.get(name)) for row in members):
                empty[name].append(label)
        if any(
            len({_normalize(row.get(name)) for row in members}) > 1 for name in SCENE_FIELDS
        ):
            inconsistent.append(label)

    if empty:
        details = "、".join(f"{name}（{_examples(labels)}）" for name, labels in empty.items())
        result._add(
            "warning", "empty_field",
            f"確認済なのに空の項目があるシーンがあります: {details}。その項目の測定から外れます",
        )
    if inconsistent:
        result._add(
            "warning", "inconsistent_scene",
            f"同じシーンの中で値が違うシーンがあります（{_examples(inconsistent)}）。"
            "測るときは多い方の値を使います。シーン単位の項目は全行で揃えてください",
        )


def _scene_label(key: tuple[str, str, str, str]) -> str:
    _work, volume, title, scene = key
    parts = [f"{volume}巻" if volume else "", title, f"シーン{scene}"]
    return " ".join(part for part in parts if part)


def _examples(values: Sequence[str]) -> str:
    shown = list(values[:_EXAMPLES])
    rest = len(values) - len(shown)
    return "、".join(shown) + (f" ほか {rest} 件" if rest > 0 else "")


def _counted(counter: Counter[str]) -> str:
    items = [f"{value}（{n}行）" for value, n in counter.most_common()]
    return _examples(items)


def format_check(result: GoldCheck) -> str:
    """分析者・PMO が読むための文にする。"""
    lines = [
        f"確認済の行: {result.checked_rows}  シーン: {result.scenes}"
        f"（目安 {result.min_scenes} 以上）  話: {result.episodes}",
        "",
    ]
    for issue in result.issues:
        mark = "✗ 誤り" if issue.level == "error" else "△ 注意"
        lines.append(f"{mark}: {issue.message}")
    if result.issues:
        lines.append("")
    if result.ready:
        lines.append("○ このまま測れます（scripts/eval_annotation.py）")
    else:
        lines.append("× このままでは測れません。「誤り」を直してください")
    return "\n".join(lines)
