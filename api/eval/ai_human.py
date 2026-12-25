"""AI の記録と、分析者が直したシートの値を比べる（docs/EVALUATION.md「AI の記録」）。

AI の記録（GAS が分析のたびに Drive に残す JSON）を「AI の値」、シートを書き出した CSV を
「人の値」として、コマの panel_id / 段落の paragraph_id で突き合わせる。LLM も API も呼ばない。

人の値は AI の値を見て直したものなので、一致率は甘めに出る（直されなかった所が正しいとは
限らない）。AI を見ずに付けた評価セット（_gold_）の代わりにはならない。
"""

from __future__ import annotations

from typing import Mapping, Sequence

from api.eval.text_compare import boundary_agreement

LOG_FORMAT = "narrative-annotator-ai-log"

# 比べる項目と、シートの見出し。登場人物・感情は「,」区切りの集合として比べる
FIELD_HEADERS: dict[str, str] = {
    "subject": "主語",
    "mid_category": "中カテゴリ",
    "sub_category": "小カテゴリ",
    "object": "目的語",
    "scene_characters": "シーンの登場人物",
    "scene_emotions": "シーンの感情",
}
SET_FIELDS = {"scene_characters", "unit_characters", "scene_emotions", "unit_emotions"}

# 種類ごとの、ID の列とコマ／段落単位の列
KIND_COLUMNS: dict[str, dict[str, str]] = {
    "panels": {"id": "panel_id", "unit_characters": "コマの登場人物", "unit_emotions": "コマの感情"},
    "paragraphs": {"id": "paragraph_id", "unit_characters": "段落の登場人物",
                   "unit_emotions": "段落の感情"},
}
UNIT_FIELDS = ("unit_characters", "unit_emotions")


def latest_records(logs: Sequence[Mapping]) -> dict[str, dict]:
    """AI の記録をまとめ、ID ごとに `at` が最も新しい行を返す（直す前の最後の AI の値）。

    Args:
        logs: AI の記録の JSON を読んだもの（1 つ以上）。

    Returns:
        ID → 記録の行。

    Raises:
        ValueError: 形式の違う記録、または種類（panels / paragraphs）の違う記録が混ざっているとき。
    """
    kinds = set()
    latest: dict[str, dict] = {}
    for log in logs:
        if log.get("format") != LOG_FORMAT:
            raise ValueError(f"AI の記録の形式ではありません（format: {log.get('format')!r}）")
        kinds.add(log.get("kind"))
        for record in log.get("records") or []:
            key = str(record.get("id", ""))
            if not key:
                continue
            if key not in latest or str(record.get("at", "")) >= str(latest[key].get("at", "")):
                latest[key] = dict(record)
    if len(kinds) > 1:
        raise ValueError(f"コマと段落の記録が混ざっています: {sorted(map(str, kinds))}")
    return latest


def sheet_units(rows: Sequence[Mapping[str, str]], kind: str) -> list[dict]:
    """シートの書き出しの行を、比べる形にする（シートの並びのまま。削除した行は除く）。

    Args:
        rows: `read_table` で読んだ行（見出し → 値）。
        kind: "panels"（漫画）か "paragraphs"（小説）。

    Raises:
        ValueError: 種類が不明か、ID の列が無いとき。
    """
    if kind not in KIND_COLUMNS:
        raise ValueError(f"種類は panels か paragraphs: {kind!r}")
    columns = KIND_COLUMNS[kind]
    if rows and columns["id"] not in rows[0]:
        raise ValueError(f"{columns['id']} の列がありません（{kind} のシートの書き出しか確かめてください）")
    units = []
    for row in rows:
        if str(row.get("deleted", "")).strip().upper() == "TRUE":
            continue
        unit_id = str(row.get(columns["id"], "")).strip()
        if not unit_id:
            continue
        unit = {"id": unit_id, "title": row.get("タイトル", ""), "scene": row.get("シーン", "")}
        for field, header in FIELD_HEADERS.items():
            unit[field] = row.get(header, "")
        for field in UNIT_FIELDS:
            unit[field] = row.get(columns[field], "")
        units.append(unit)
    return units


def _normalize(field: str, value) -> str | frozenset:
    text = "" if value is None else str(value).strip()
    if field in SET_FIELDS:
        return frozenset(part.strip() for part in text.split(",") if part.strip())
    return text


def _is_blank(field: str, value) -> bool:
    return not _normalize(field, value)


def _rate(agree: int, compared: int) -> float:
    return round(agree / compared, 3) if compared else 0.0


def compare_ai_human(records: Mapping[str, Mapping], units: Sequence[Mapping]) -> dict:
    """AI の値と人の値を突き合わせる。

    人の値が空の項目は「人が見ていない」かもしれないので、一致にも不一致にも数えず、
    `blank` に件数だけ出す。シーンの区切りは、番号ではなく位置で比べる（漫画の分析は
    シーン番号を最後に振り直すため）。

    Args:
        records: `latest_records` の結果。
        units: `sheet_units` の結果（シートの並び）。

    Returns:
        matched / ai_only / sheet_only、項目ごとの一致（fields）、中+小の一致（mid_sub）、
        区切りの一致（boundary）、直された所の一覧（corrections）。
    """
    pairs = [(records[u["id"]], u) for u in units if u["id"] in records]
    sheet_ids = {u["id"] for u in units}
    fields_to_compare = [*FIELD_HEADERS, *UNIT_FIELDS]

    fields: dict[str, dict] = {}
    corrections: list[dict] = []
    for field in fields_to_compare:
        compared = agree = blank = 0
        for ai, human in pairs:
            if _is_blank(field, human.get(field)):
                if not _is_blank(field, ai.get(field)):
                    blank += 1
                continue
            compared += 1
            if _normalize(field, ai.get(field)) == _normalize(field, human.get(field)):
                agree += 1
            else:
                corrections.append({"id": human["id"], "field": field,
                                    "ai": str(ai.get(field) or ""), "human": str(human.get(field) or "")})
        if compared or blank:
            fields[field] = {"compared": compared, "agree": agree, "rate": _rate(agree, compared),
                             "blank": blank}
    for field in ("mid_category", "sub_category"):
        fields.setdefault(field, {"compared": 0, "agree": 0, "rate": 0.0, "blank": 0})

    both = [(a, h) for a, h in pairs
            if not _is_blank("mid_category", h.get("mid_category"))
            and not _is_blank("sub_category", h.get("sub_category"))]
    mid_sub_agree = sum(
        _normalize("mid_category", a.get("mid_category")) == _normalize("mid_category", h.get("mid_category"))
        and _normalize("sub_category", a.get("sub_category")) == _normalize("sub_category", h.get("sub_category"))
        for a, h in both
    )

    # 区切りは、突き合わせた行だけをシートの並びにして比べる（章をまたぐ所は区切りに数えない）
    ai_rows = [{"paragraph_id": h["id"], "_title": h.get("title", ""), "scene": a.get("scene")}
               for a, h in pairs]
    human_rows = [{"paragraph_id": h["id"], "_title": h.get("title", ""), "scene": h.get("scene")}
                  for _, h in pairs]
    boundary = boundary_agreement(ai_rows, human_rows) if pairs else \
        {"precision": 0.0, "recall": 0.0, "f1": 0.0}

    corrections.sort(key=lambda c: (fields_to_compare.index(c["field"]), c["id"]))
    return {
        "matched": len(pairs),
        "ai_only": len(set(records) - sheet_ids),
        "sheet_only": len(sheet_ids - set(records)),
        "fields": fields,
        "mid_sub": {"compared": len(both), "agree": mid_sub_agree, "rate": _rate(mid_sub_agree, len(both))},
        "boundary": boundary,
        "corrections": corrections,
    }


FIELD_LABELS = {**FIELD_HEADERS, "unit_characters": "コマ／段落の登場人物",
                "unit_emotions": "コマ／段落の感情"}


def format_report(result: Mapping) -> str:
    """比較の結果を、人が読む文にする。"""
    lines = [
        f"突き合わせた行: {result['matched']}（AI の記録だけ {result['ai_only']}・"
        f"シートだけ {result['sheet_only']}）",
        "",
        "項目\t比べた数\t一致\t一致率\t人の値が空",
    ]
    for field, stats in result["fields"].items():
        lines.append(f"{FIELD_LABELS.get(field, field)}\t{stats['compared']}\t{stats['agree']}\t"
                     f"{stats['rate']:.3f}\t{stats['blank']}")
    mid_sub = result["mid_sub"]
    lines.append(f"中+小カテゴリ\t{mid_sub['compared']}\t{mid_sub['agree']}\t{mid_sub['rate']:.3f}\t-")
    boundary = result["boundary"]
    lines += [
        "",
        f"シーンの区切り（人の値を正）: 適合率 {boundary['precision']:.3f}・"
        f"再現率 {boundary['recall']:.3f}・F1 {boundary['f1']:.3f}",
        f"直された所: {len(result['corrections'])} 件",
        "",
        "注: 人の値は AI の値を見て直したものなので、一致率は甘めに出ます。",
    ]
    return "\n".join(lines)


def corrections_tsv(result: Mapping) -> str:
    """直された所の一覧を TSV にする（見出しつき）。"""
    def clean(value: str) -> str:
        return str(value).replace("\t", " ").replace("\n", " ")

    lines = ["\t".join(["id", "項目", "AI の値", "人の値"])]
    for c in result["corrections"]:
        lines.append("\t".join([clean(c["id"]), FIELD_LABELS.get(c["field"], c["field"]),
                                clean(c["ai"]), clean(c["human"])]))
    return "\n".join(lines) + "\n"
