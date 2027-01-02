"""PoC の人の判定を数える処理の試験（語は架空）。"""
from api.eval.background_poc_tally import rows_for_export, tally_elements, tally_review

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


# ---- 作中で描かれた出来事の想起（承認者の返事で、含めるか含めないかを切り替える） ----

IN_STORY_HEAD = HEAD + ["作中の出来事"]
IN_STORY_ROWS = [IN_STORY_HEAD,
                 _row(1, "有り", "正しい") + [""], _row(2, "有り", "正しい") + ["作中"],
                 _row(3, "有り") + ["作中"], _row(4, "無し") + [""]]


def test_in_story_rows_are_counted_as_usual_when_included_and_listed() -> None:
    t = tally_review(IN_STORY_ROWS, blank_none_is_correct=False, include_in_story=True)
    assert t["has"]["rows"] == 3 and t["has"]["correct"] == 2
    assert t["in_story_scenes"] == [2, 3], "含めるときも、どの行が作中の出来事かは分かる"
    assert t["excluded_in_story"] == []


def test_in_story_rows_count_as_none_when_excluded_so_the_scene_total_stays() -> None:
    t = tally_review(IN_STORY_ROWS, blank_none_is_correct=False, include_in_story=False)
    assert t["has"] == {"rows": 1, "correct": 1, "wrong": 0, "missed": 0, "unjudged": 0}
    assert t["none"]["rows"] == 3, "背景史に数えないだけで、シーンは無しとして残す（割合の分母を変えない）"
    assert t["none"]["unjudged"] == 3, "人の判定は有りに対するものなので、無しとしては未判定"
    assert t["excluded_in_story"] == [2, 3]


def test_tables_without_the_in_story_column_are_read_as_before() -> None:
    assert tally_review(ROWS, blank_none_is_correct=False, include_in_story=False)["has"]["rows"] == 3


def test_rows_for_export_keeps_every_scene_and_turns_in_story_only_scenes_into_none() -> None:
    assert rows_for_export(IN_STORY_ROWS, include_in_story=True) == IN_STORY_ROWS
    kept = rows_for_export(IN_STORY_ROWS, include_in_story=False)
    assert kept[0] == IN_STORY_HEAD
    assert [(r[0], r[1]) for r in kept[1:]] == [(1, "有り"), (2, "無し"), (3, "無し"), (4, "無し")], \
        "シーンの行は残し、作中の行しか無いシーンは無しにする"
    assert kept[2][2] == "" and kept[2][-1] == "", "無しにした行は、主体などの背景史の値と印を空にする"
    assert kept[2][3] == "正しい" and kept[2][-2] == "作品A", "人の判定・作品などの列はそのまま"


def test_rows_for_export_drops_an_in_story_row_when_the_scene_has_another_background() -> None:
    rows = [IN_STORY_HEAD, _row(1, "有り", "正しい") + [""], _row(1, "有り") + ["作中"], _row(2, "有り") + ["作中"]]
    kept = rows_for_export(rows, include_in_story=False)
    assert [(r[0], r[1]) for r in kept[1:]] == [(1, "有り"), (2, "無し")], "シーンはほかの行で残るので、作中の行だけを外す"


def test_scenes_of_different_episodes_are_told_apart() -> None:
    head = ["話"] + IN_STORY_HEAD
    rows = [head, ["第1話"] + _row(1, "有り") + [""], ["第2話"] + _row(1, "有り") + ["作中"]]
    kept = rows_for_export(rows, include_in_story=False)
    assert [(r[0], r[2]) for r in kept[1:]] == [("第1話", "有り"), ("第2話", "無し")], "話が違えば別のシーン"


# ---- 確信度の区分ごと・4 要素ごとの集計（JUL-667） ----

ELEMENT_HEAD = ["シーン", "背景史", "確信度", "物語内容大", "機能小", "人の判定", "人の備考", "作中の出来事"]


def _el(scene: int, conf: str, judge: str = "", note: str = "", in_story: str = "", has: str = "有り") -> list:
    return [scene, has, conf, "甲", "乙", judge, note, in_story]


ELEMENT_ROWS = [ELEMENT_HEAD,
                _el(1, "0.35", "正しい"),
                _el(2, "0.4", "違う"),
                _el(3, "0.6", "正しい", "直す: 物語内容大 = 丙"),
                _el(4, "0.85", "正しい", "直す: 物語内容大 = 丙\n直す: 機能小 = 丁"),
                _el(5, "0.9"),
                _el(6, "0.5", "正しい", "", "作中"),
                _el(7, "", "", "", "", "無し")]


def test_tally_elements_counts_background_rows_by_confidence_band() -> None:
    t = tally_elements(ELEMENT_ROWS, include_in_story=True)
    assert t["bands"] == {
        "0.5未満": {"rows": 2, "correct": 1, "wrong": 1, "unjudged": 0},
        "0.5〜0.8": {"rows": 2, "correct": 2, "wrong": 0, "unjudged": 0},
        "0.8以上": {"rows": 2, "correct": 1, "wrong": 0, "unjudged": 1},
    }, "無しの行は数えない。区分の境目は 0.5 と 0.8 を上の区分に入れる"


def test_tally_elements_counts_fixed_fields_among_rows_judged_correct() -> None:
    t = tally_elements(ELEMENT_ROWS, include_in_story=True)
    assert t["judged_correct"] == 4
    assert t["fixed"]["物語内容大"] == 2
    assert t["fixed"]["機能小"] == 1
    assert t["fixed"]["描写手法大"] == 0, "表に無い項目も 0 として並べる"


def test_tally_elements_leaves_out_in_story_rows_when_not_included() -> None:
    t = tally_elements(ELEMENT_ROWS, include_in_story=False)
    assert t["bands"]["0.5〜0.8"]["rows"] == 1
    assert t["judged_correct"] == 3


def test_tally_elements_reads_only_fix_lines_and_keeps_other_note_text() -> None:
    rows = [ELEMENT_HEAD, _el(1, "0.7", "正しい", "承認者のメモ: 直す: 物語内容大 = 丙 とは書かない")]
    t = tally_elements(rows, include_in_story=True)
    assert t["fixed"]["物語内容大"] == 0, "行の頭が「直す: 」でない文は、直した値として読まない"
