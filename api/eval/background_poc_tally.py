"""背景史の PoC の表に付いた人の判定を数える。

数え方は全体 PMO の決まり（JUL-667）に従う。
- AI が「無し」とした行の空欄は、承認者の「確認した」という返事の後だけ「正しい」に数える
- AI が「有り」とした行の空欄は、いつでも未判定のまま
- 有無の判定と、4 要素の違い（人の備考に書かれる）は分けて数える
"""
from __future__ import annotations

from typing import Collection, Sequence

JUDGEMENTS = {"正しい": "correct", "違う": "wrong", "見落とし": "missed"}


def _empty_counts() -> dict[str, int]:
    return {"rows": 0, "correct": 0, "wrong": 0, "missed": 0, "unjudged": 0}


IN_STORY_COLUMN = "作中の出来事"


def _is_in_story(head: Sequence[str], cells: Sequence) -> bool:
    """作中で描かれた出来事の印の付いた行か。列の無い古い表では False。"""
    return IN_STORY_COLUMN in head and str(cells[head.index(IN_STORY_COLUMN)]).strip() == "作中"


def rows_for_export(values: Sequence[Sequence], include_in_story: bool) -> list[list]:
    """書き出しに渡す行。含めないときは、作中の出来事の印の付いた行だけを外す（見出しは残す）。"""
    head = [str(h) for h in values[0]]
    return [list(values[0])] + [list(row) for row in values[1:]
                                if include_in_story or not _is_in_story(head, list(row) + [""] * len(head))]


def tally_review(values: Sequence[Sequence], blank_none_is_correct: bool,
                 wrong_subject_scenes: Collection[int] = (), include_in_story: bool = True) -> dict:
    """表の値（見出しの行つき）から、判定の件数を数える。

    Args:
        values: シートの値。1 行目は見出し（シーン・背景史・人の判定・人の備考を含む）。
        blank_none_is_correct: 承認者の「確認した」が届いた後なら True。
        wrong_subject_scenes: 有無は合っているが主体の人物が違うと分かったシーン番号。有無の数とは別に数える。
        include_in_story: 作中で描かれた出来事の想起を背景史に含めるか（承認者の返事）。
            False なら、印の付いた行を数えず、excluded_in_story に並べる。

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
    for row in values[1:]:
        cells = list(row) + [""] * (len(head) - len(row))
        judge = str(cells[col["人の判定"]]).strip()
        if judge and judge not in JUDGEMENTS:
            raise ValueError(f"判定の値が選択肢にない: {judge}")
        if _is_in_story(head, cells):
            result["in_story_scenes"].append(int(cells[col["シーン"]]))
            if not include_in_story:
                result["excluded_in_story"].append(int(cells[col["シーン"]]))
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
