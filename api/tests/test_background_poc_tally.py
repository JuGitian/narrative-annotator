"""PoC の人の判定を数える処理の試験（語は架空）。"""
from api.eval.background_poc_tally import tally_review

HEAD = ["シーン", "背景史", "主体", "人の判定", "人の備考", "作品"]


def _row(scene: int, has: str, judge: str = "", note: str = "") -> list:
    return [scene, has, "甲" if has == "有り" else "", judge, note, "作品A"]


ROWS = [HEAD,
        _row(1, "無し"), _row(2, "無し", "見落とし", "過去の話がある"), _row(3, "無し", "正しい"),
        _row(4, "有り", "正しい", "機能の小が違う"), _row(5, "有り", "違う"), _row(6, "有り")]


def test_blank_none_rows_are_unjudged_until_the_approver_confirms() -> None:
    t = tally_review(ROWS, blank_none_is_correct=False)
    assert t["none"] == {"rows": 3, "correct": 1, "missed": 1, "wrong": 0, "unjudged": 1}


def test_blank_none_rows_count_as_correct_after_confirmation() -> None:
    t = tally_review(ROWS, blank_none_is_correct=True)
    assert t["none"] == {"rows": 3, "correct": 2, "missed": 1, "wrong": 0, "unjudged": 0}


def test_background_rows_are_never_filled_and_element_notes_are_counted_separately() -> None:
    t = tally_review(ROWS, blank_none_is_correct=True)
    assert t["has"] == {"rows": 3, "correct": 1, "wrong": 1, "missed": 0, "unjudged": 1}
    assert t["has_with_element_notes"] == 1, "有無が正しくても、要素の違いは備考の行として別に数える"
    assert t["missed_scenes"] == [2]


def test_unknown_judgement_is_rejected() -> None:
    import pytest
    with pytest.raises(ValueError):
        tally_review([HEAD, _row(1, "無し", "たぶん")], blank_none_is_correct=False)


def test_tally_counts_rows_whose_subject_was_wrong_separately() -> None:
    values = [["シーン", "背景史", "人の判定", "人の備考"], ["23", "有り", "正しい", ""], ["24", "無し", "", ""]]
    result = tally_review(values, blank_none_is_correct=True, wrong_subject_scenes={23})
    assert result["has"]["correct"] == 1, "有無の判定はそのまま"
    assert result["has_wrong_subject"] == [23]
    assert tally_review(values, blank_none_is_correct=True)["has_wrong_subject"] == []
