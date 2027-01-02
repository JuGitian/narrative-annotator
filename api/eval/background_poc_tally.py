"""背景史の PoC の表に付いた人の判定を数える。

数え方は全体 PMO の決まり（JUL-667）に従う。
- AI が「無し」とした行の空欄は、承認者の「確認した」という返事の後だけ「正しい」に数える
- AI が「有り」とした行の空欄は、いつでも未判定のまま
- 有無の判定と、4 要素の違い（人の備考に書かれる）は分けて数える
"""
from __future__ import annotations

import re
from typing import Collection, Sequence

JUDGEMENTS = {"正しい": "correct", "違う": "wrong", "見落とし": "missed"}


def _empty_counts() -> dict[str, int]:
    return {"rows": 0, "correct": 0, "wrong": 0, "missed": 0, "unjudged": 0}


IN_STORY_COLUMN = "作中の出来事"


def _is_in_story(head: Sequence[str], cells: Sequence) -> bool:
    """作中で描かれた出来事の印の付いた行か。列の無い古い表では False。"""
    return IN_STORY_COLUMN in head and str(cells[head.index(IN_STORY_COLUMN)]).strip() == "作中"


# 無しとして扱う行で空にする列（背景史の中身）。要約・人の判定・作品などは残す
_BACKGROUND_VALUE_COLUMNS = (
    "主体", "連鎖名", "物語内容大", "物語内容小", "描写手法大", "描写手法小", "機能大", "機能小", "受容過程大", "受容過程小",
    "根拠", "確信度", "理由", "語彙外", "小カテゴリ未決", IN_STORY_COLUMN,
)


def _scene_key(head: Sequence[str], cells: Sequence) -> tuple:
    """シーンの識別。話の列があれば話も込みにする（話が変わるとシーン番号が 1 から振り直されるため）。"""
    episode = str(cells[head.index("話")]) if "話" in head else ""
    return episode, str(cells[head.index("シーン")])


def _scenes_with_other_background(head: Sequence[str], rows: Sequence[Sequence]) -> set[tuple]:
    """作中の印の無い「有り」の行を持つシーン。"""
    return {_scene_key(head, cells) for cells in rows
            if str(cells[head.index("背景史")]).strip() == "有り" and not _is_in_story(head, cells)}


def rows_for_export(values: Sequence[Sequence], include_in_story: bool) -> list[list]:
    """書き出しに渡す行。含めないときも、シーンの数（割合の分母）は変えない。

    作中の出来事の行しか無いシーンは、行を残して背景史を「無し」にし、背景史の中身の列を空にする。
    同じシーンにほかの「有り」の行があれば、シーンはその行で残るので、作中の行だけを外す。
    """
    head = [str(h) for h in values[0]]
    rows = [list(row) + [""] * (len(head) - len(row)) for row in values[1:]]
    if include_in_story:
        return [list(values[0])] + [list(row) for row in values[1:]]
    others = _scenes_with_other_background(head, rows)
    kept: list[list] = [list(values[0])]
    turned: set[tuple] = set()
    for cells in rows:
        if not _is_in_story(head, cells):
            kept.append(cells)
            continue
        key = _scene_key(head, cells)
        if key in others or key in turned:
            continue
        turned.add(key)
        none_row = list(cells)
        none_row[head.index("背景史")] = "無し"
        for name in _BACKGROUND_VALUE_COLUMNS:
            if name in head:
                none_row[head.index(name)] = ""
        kept.append(none_row)
    return kept


def tally_review(values: Sequence[Sequence], blank_none_is_correct: bool,
                 wrong_subject_scenes: Collection[int] = (), include_in_story: bool = True) -> dict:
    """表の値（見出しの行つき）から、判定の件数を数える。

    Args:
        values: シートの値。1 行目は見出し（シーン・背景史・人の判定・人の備考を含む）。
        blank_none_is_correct: 承認者の「確認した」が届いた後なら True。
        wrong_subject_scenes: 有無は合っているが主体の人物が違うと分かったシーン番号。有無の数とは別に数える。
        include_in_story: 作中で描かれた出来事の想起を背景史に含めるか（承認者の返事）。
            False なら、印の付いた行は背景史に数えず、シーンは「無し」（未判定）として数える。
            ほかの「有り」の行のあるシーンでは、印の付いた行を数えない。どちらも excluded_in_story に並べる。

    Returns:
        none・has ごとの件数、備考のある「有り」の行数、見落としのシーン番号、主体の違う「有り」のシーン番号、
        作中の出来事の印の付いたシーン番号（in_story_scenes）と、数えずに外したシーン番号（excluded_in_story）。

    Raises:
        ValueError: 判定の列に、選択肢にない値があるとき。
    """
    head = [str(h) for h in values[0]]
    col = {name: head.index(name) for name in ("シーン", "背景史", "人の判定", "人の備考")}
    result = {"none": _empty_counts(), "has": _empty_counts(), "has_with_element_notes": 0, "missed_scenes": [],
              "has_wrong_subject": [], "in_story_scenes": [], "excluded_in_story": []}
    padded = [list(row) + [""] * (len(head) - len(row)) for row in values[1:]]
    others = _scenes_with_other_background(head, padded)
    turned: set[tuple] = set()
    for cells in padded:
        judge = str(cells[col["人の判定"]]).strip()
        if judge and judge not in JUDGEMENTS:
            raise ValueError(f"判定の値が選択肢にない: {judge}")
        in_story = _is_in_story(head, cells)
        if in_story:
            result["in_story_scenes"].append(int(cells[col["シーン"]]))
        if in_story and not include_in_story:
            # 背景史に数えないだけで、シーンは残す。ほかの「有り」の行があればシーンはそちらで数える
            result["excluded_in_story"].append(int(cells[col["シーン"]]))
            key = _scene_key(head, cells)
            if key in others or key in turned:
                continue
            turned.add(key)
            # 人の判定は「有り」に対するものなので、無しとしては未判定
            result["none"]["rows"] += 1
            result["none"]["unjudged"] += 1
            continue
        kind = "has" if str(cells[col["背景史"]]).strip() == "有り" else "none"
        counts = result[kind]
        counts["rows"] += 1
        if judge:
            counts[JUDGEMENTS[judge]] += 1
        elif kind == "none" and blank_none_is_correct:
            counts["correct"] += 1
        else:
            counts["unjudged"] += 1
        if judge == "見落とし":
            result["missed_scenes"].append(int(cells[col["シーン"]]))
        if kind == "has" and int(cells[col["シーン"]]) in set(wrong_subject_scenes):
            result["has_wrong_subject"].append(int(cells[col["シーン"]]))
        if kind == "has" and str(cells[col["人の備考"]]).strip():
            result["has_with_element_notes"] += 1
    return result


# 「直す」で直せる項目（確認の画面の BG_REVIEW_FIX_FIELDS と同じ並び）
FIX_FIELDS = ("物語内容大", "物語内容小", "描写手法大", "描写手法小", "機能大", "機能小", "受容過程大", "受容過程小")
# 確認の画面が人の備考に書く行の形（BgReviewLogic.gs の BG_FIX_NOTE_LINE と同じ）
_FIX_LINE = re.compile(r"^直す: ([^=]+?) = .*$")
# 確信度の区分。境目の値は上の区分に入れる
CONFIDENCE_BANDS = (("0.5未満", 0.0, 0.5), ("0.5〜0.8", 0.5, 0.8), ("0.8以上", 0.8, float("inf")))


def _band_of(confidence: str) -> str | None:
    """確信度の文字を区分の名前にする。空や数でなければ None。"""
    try:
        value = float(confidence)
    except ValueError:
        return None
    for name, low, high in CONFIDENCE_BANDS:
        if low <= value < high:
            return name
    return None


def _fixed_fields(note: str) -> set[str]:
    """人の備考から「直す: 項目 = 値」の行だけを読み、直された項目の名前を返す。"""
    fields = set()
    for line in str(note).splitlines():
        match = _FIX_LINE.match(line.strip())
        if match and match.group(1).strip() in FIX_FIELDS:
            fields.add(match.group(1).strip())
    return fields


def tally_elements(values: Sequence[Sequence], include_in_story: bool) -> dict:
    """「有り」の行を、確信度の区分ごとと、4 要素の項目ごとに数える（JUL-667）。

    Args:
        values: シートの値。1 行目は見出し（背景史・確信度・人の判定・人の備考を含む）。
        include_in_story: 作中で描かれた出来事の想起を数えるか。False なら印の付いた行を外す。

    Returns:
        bands: 区分ごとの {rows, correct, wrong, unjudged}。
        judged_correct: 有無が「正しい」と判定された行の数（要素の割合の分母）。
        fixed: 項目ごとに、「正しい」の行のうち「直す」で直された行の数。

    Raises:
        ValueError: 判定の列に、選択肢にない値があるとき。
    """
    head = [str(h) for h in values[0]]
    col = {name: head.index(name) for name in ("背景史", "確信度", "人の判定", "人の備考")}
    bands = {name: {"rows": 0, "correct": 0, "wrong": 0, "unjudged": 0} for name, _, _ in CONFIDENCE_BANDS}
    fixed = {field: 0 for field in FIX_FIELDS}
    judged_correct = 0
    for row in values[1:]:
        cells = list(row) + [""] * (len(head) - len(row))
        if str(cells[col["背景史"]]).strip() != "有り":
            continue
        if not include_in_story and _is_in_story(head, cells):
            continue
        judge = str(cells[col["人の判定"]]).strip()
        if judge and judge not in JUDGEMENTS:
            raise ValueError(f"判定の値が選択肢にない: {judge}")
        band = _band_of(str(cells[col["確信度"]]).strip())
        if band is not None:
            counts = bands[band]
            counts["rows"] += 1
            counts[{"正しい": "correct", "違う": "wrong"}.get(judge, "unjudged")] += 1
        if judge == "正しい":
            judged_correct += 1
            for field in _fixed_fields(cells[col["人の備考"]]):
                fixed[field] += 1
    return {"bands": bands, "judged_correct": judged_correct, "fixed": fixed}
