"""ページの画像から背景史を付ける PoC の純粋関数の試験（JUL-667）。語はすべて架空。"""

import pytest

from api.annotator.background_pages import (
    REVIEW_HEADERS,
    build_pages_prompt,
    build_pages_schema,
    build_content_retry_prompt,
    build_minor_retry_prompt,
    chain_content_hints,
    content_missing,
    merge_content_retry,
    carry_over,
    estimate_pages_input_tokens,
    merge_minor_retry,
    minor_undecided,
    parse_pages_response,
    review_rows,
)

VOCAB = {"elements": {
    "content": {"majors": ["甲の出来事"], "minors": {"甲の出来事": ["甲の一"]}},
    "method": {"majors": ["回想"], "minors": {"回想": ["夢"]}},
    "function": {"majors": ["動機"], "minors": {"動機": []}},
    "acceptance": {"majors": ["共感"], "minors": {"共感": []}},
}}
PAGES = [{"page": 4, "panels": 2}, {"page": 5, "panels": 3}]


def _elements(content=(), method=(), minors=()):
    return {"content": {"majors": list(content), "minors": list(minors)}, "method": {"majors": list(method), "minors": []},
            "function": {"majors": [], "minors": []}, "acceptance": {"majors": [], "minors": []}}


def test_schema_requires_scene_range_background_flag_and_evidence() -> None:
    schema = build_pages_schema(VOCAB)
    scene = schema["properties"]["scenes"]["items"]
    assert {"scene_no", "start_page", "end_page", "summary", "has_background", "links"} <= set(scene["required"])
    link = scene["properties"]["links"]["items"]
    assert {"subject", "chain_name", "content", "method", "function", "acceptance", "evidence", "reason",
            "confidence"} <= set(link["required"])
    assert link["properties"]["content"]["properties"]["pairs"]["items"]["enum"] == ["甲の出来事 > 甲の一"], \
        "大と小を 1 組で選ばせる"
    evidence = link["properties"]["evidence"]["items"]
    assert set(evidence["required"]) == {"page", "panel"}


def test_prompt_lists_pages_vocabulary_and_examples_without_other_text() -> None:
    examples = [{"scene": {"no": 1, "subject": "乙", "mid": "導入", "sub": "日常の描写"}, "none": True, "links": []}]
    prompt = build_pages_prompt("作品A", VOCAB, examples, PAGES)
    assert "作品A" in prompt
    assert "4 ページ（コマ 2）" in prompt and "5 ページ（コマ 3）" in prompt
    assert "甲の出来事" in prompt and "回想" in prompt
    assert "背景史に当たらない" in prompt, "見本を載せる"


def test_estimate_counts_images_and_text() -> None:
    small = estimate_pages_input_tokens(2, "あ" * 10)
    large = estimate_pages_input_tokens(4, "あ" * 10)
    assert large - small == 2 * 1300, "1 枚あたり 1300 トークンとして数える（上に丸めた見込み）"
    assert estimate_pages_input_tokens(0, "あ" * 100) >= 300, "文字はバイト数で多めに数える"


def test_parse_keeps_vocab_words_marks_others_and_drops_evidence_outside_pages() -> None:
    data = {"scenes": [
        {"scene_no": 1, "start_page": 4, "end_page": 4, "summary": "要約", "has_background": False, "links": []},
        {"scene_no": 2, "start_page": 5, "end_page": 5, "summary": "要約二", "has_background": True, "links": [
            {"subject": "甲", "chain_name": "甲の過去", "reason": "理由", "confidence": 1.7,
             "evidence": [{"page": 5, "panel": 2}, {"page": 99, "panel": 1}, {"page": 5, "panel": 9}],
             **_elements(content=["甲の出来事", "知らない語"], minors=["甲の一"], method=["回想"])}]},
    ]}
    scenes = parse_pages_response(data, VOCAB, PAGES)
    assert scenes[0]["has_background"] is False and scenes[0]["links"] == []
    link = scenes[1]["links"][0]
    assert link["content"] == {"majors": ["甲の出来事"], "minors": ["甲の一"]}
    assert link["method"]["majors"] == ["回想"]
    assert [(m["word"], m["kind"]) for m in link["review"]] == [("知らない語", "unknown_major"), ("回想", "minor_undecided")]
    assert link["evidence"] == [{"page": 5, "panel": 2}], "範囲の外のページ・無いコマは捨てる"
    assert link["confidence"] == 1.0, "0〜1 に収める"


def test_parse_treats_background_without_links_as_none() -> None:
    data = {"scenes": [{"scene_no": 1, "start_page": 4, "end_page": 5, "summary": "", "has_background": True,
                        "links": []}]}
    assert parse_pages_response(data, VOCAB, PAGES)[0]["has_background"] is False


def test_parse_rejects_scene_pages_outside_range() -> None:
    data = {"scenes": [{"scene_no": 1, "start_page": 3, "end_page": 4, "summary": "", "has_background": False,
                        "links": []}]}
    with pytest.raises(ValueError, match="ページ"):
        parse_pages_response(data, VOCAB, PAGES)


def test_review_rows_are_unconfirmed_with_blank_human_columns_and_panel_ids() -> None:
    data = {"scenes": [
        {"scene_no": 1, "start_page": 4, "end_page": 4, "summary": "要約", "has_background": False, "links": []},
        {"scene_no": 2, "start_page": 5, "end_page": 5, "summary": "要約二", "has_background": True, "links": [
            {"subject": "甲", "chain_name": "甲の過去", "reason": "理由", "confidence": 0.6,
             "evidence": [{"page": 5, "panel": 2}], **_elements(content=["甲の出来事"], method=["回想"])}]},
    ]}
    scenes = parse_pages_response(data, VOCAB, PAGES)
    rows = review_rows("作品A", scenes, {(5, 2): "p005-abcd"})
    table = [dict(zip(REVIEW_HEADERS, row)) for row in rows]
    assert len(table) == 2, "背景史の無いシーンも 1 行（見落としを付けられるように）"
    assert table[0]["背景史"] == "無し" and table[0]["人の判定"] == ""
    assert table[1]["背景史"] == "有り" and table[1]["主体"] == "甲"
    assert table[1]["物語内容大"] == "甲の出来事" and table[1]["描写手法大"] == "回想"
    assert table[1]["根拠"] == "5-2（p005-abcd）"
    assert all(row["確認済"] is False for row in table)
    assert all(row["作品"] == "作品A" for row in table)
    assert {"人の判定", "人の備考"} <= set(REVIEW_HEADERS)


def test_pages_from_panels_uses_final_box_skips_deleted_and_orders_by_reading_order() -> None:
    from api.annotator.background_pages import pages_from_panels

    rows = [
        {"ページ": "5", "order": "2", "panel_id": "p5b", "bbox_ai": "0.5,0,0.5,1", "bbox_final": "", "deleted": "FALSE"},
        {"ページ": "5", "order": "1", "panel_id": "p5a", "bbox_ai": "0,0,0.5,1", "bbox_final": "0,0,0.4,1", "deleted": "FALSE"},
        {"ページ": "5", "order": "3", "panel_id": "p5x", "bbox_ai": "0,0,1,1", "bbox_final": "", "deleted": "TRUE"},
        {"ページ": "4", "order": "1", "panel_id": "p4a", "bbox_ai": "0,0,1,1", "bbox_final": "", "deleted": "FALSE"},
        {"ページ": "9", "order": "1", "panel_id": "p9a", "bbox_ai": "0,0,1,1", "bbox_final": "", "deleted": "FALSE"},
    ]
    pages, ids = pages_from_panels(rows, 4, 6)
    assert [p["page"] for p in pages] == [4, 5, 6], "範囲のページはコマが無くても並べる"
    assert pages[1]["panels"] == 2 and pages[2]["panels"] == 0
    assert pages[1]["boxes"] == [[0.0, 0.0, 0.4, 1.0], [0.5, 0.0, 0.5, 1.0]], "人が直した枠を使い、読み順に並べる"
    assert ids == {(4, 1): "p4a", (5, 1): "p5a", (5, 2): "p5b"}


GIVEN = [{"scene_no": 1, "start_page": 4, "end_page": 4}, {"scene_no": 2, "start_page": 5, "end_page": 5}]


def test_prompt_lists_given_scenes_when_scene_division_is_given() -> None:
    prompt = build_pages_prompt("作品A", VOCAB, [], PAGES, scenes=GIVEN)
    assert "S1: 4〜4 ページ" in prompt and "S2: 5〜5 ページ" in prompt
    assert "区切りは変えず" in prompt


def test_parse_with_given_scenes_uses_given_pages_and_fills_missing_scenes_as_none() -> None:
    data = {"scenes": [{"scene_no": 2, "start_page": 4, "end_page": 5, "summary": "要約", "has_background": True,
                        "links": [{"subject": "甲", "chain_name": "過去", "reason": "", "confidence": 0.5,
                                   "evidence": [{"page": 5, "panel": 1}], **_elements(content=["甲の出来事"])}]},
                       {"scene_no": 7, "start_page": 5, "end_page": 5, "summary": "", "has_background": False,
                        "links": []}]}
    scenes = parse_pages_response(data, VOCAB, PAGES, given=GIVEN)
    assert [(s["scene_no"], s["start_page"], s["end_page"]) for s in scenes] == [(1, 4, 4), (2, 5, 5)], \
        "渡した区切りのページを使い、無い番号は捨て、答えの無いシーンは無しで埋める"
    assert scenes[0]["has_background"] is False and scenes[0]["summary"] == ""
    assert scenes[1]["has_background"] is True


PREV_SCENES = [
    {"scene_no": 1, "start_page": 4, "end_page": 4, "summary": "甲が旅に出る。", "has_background": False, "links": []},
    {"scene_no": 2, "start_page": 5, "end_page": 5, "summary": "甲が昔を思い出す。", "has_background": True,
     "links": [{"subject": "甲", "chain_name": "故郷の火事"}, {"subject": "甲", "chain_name": "故郷の火事"}]},
    {"scene_no": 3, "start_page": 6, "end_page": 6, "summary": "", "has_background": False, "links": []},
]


def test_carry_over_keeps_summaries_and_unique_chains_of_the_previous_episode() -> None:
    carried = carry_over("第 1 話", PREV_SCENES)
    assert carried == {"episode": "第 1 話", "summaries": ["甲が旅に出る。", "甲が昔を思い出す。"],
                       "chains": [{"subject": "甲", "chain_name": "故郷の火事", "in_story": False}]}


def test_prompt_lists_previous_episodes_and_asks_to_reuse_chain_names() -> None:
    prompt = build_pages_prompt("作品A", VOCAB, [], PAGES, previous=[carry_over("第 1 話", PREV_SCENES)])
    assert "【これまでの話】" in prompt and "第 1 話: 甲が旅に出る。／甲が昔を思い出す。" in prompt
    assert "甲: 故郷の火事" in prompt and "同じ連鎖名" in prompt


def test_prompt_without_previous_has_no_previous_section() -> None:
    assert "【これまでの話】" not in build_pages_prompt("作品A", VOCAB, [], PAGES)


def _scene_with(method_pairs, content_pairs=("甲の出来事 > 甲の一",)) -> dict:
    return {"scenes": [{"scene_no": 2, "start_page": 5, "end_page": 5, "summary": "要約", "has_background": True,
                        "links": [{"subject": "甲", "chain_name": "甲の過去", "reason": "", "confidence": 0.5,
                                   "evidence": [], "content": {"pairs": list(content_pairs)},
                                   "method": {"pairs": list(method_pairs)}, "function": {"pairs": []},
                                   "acceptance": {"pairs": []}}]}]}


def test_review_rows_show_the_kind_of_each_mark_and_undecided_minors_separately() -> None:
    scenes = parse_pages_response(_scene_with(["回想 > 知らない小"], ["甲の出来事 > 夢"]), VOCAB, PAGES)
    row = dict(zip(REVIEW_HEADERS, review_rows("作品A", scenes, {})[0]))
    assert row["語彙外"] == "別の要素の語: 夢, 語彙に無い小: 知らない小", "語彙に無い語と、ほかの印を見分けられる"
    assert row["小カテゴリ未決"] == "物語内容: 甲の出来事, 描写手法: 回想"


def test_wrong_parent_is_labelled_with_the_right_major() -> None:
    vocab = {"elements": {**VOCAB["elements"], "content": {
        "majors": ["甲の出来事", "乙の出来事"], "minors": {"甲の出来事": ["甲の一"], "乙の出来事": ["乙の一"]}}}}
    scenes = parse_pages_response(_scene_with(["回想 > 夢"], ["甲の出来事 > 乙の一"]), vocab, PAGES)
    row = dict(zip(REVIEW_HEADERS, review_rows("作品A", scenes, {})[0]))
    assert row["語彙外"] == "親の大が違う: 乙の一（正しい大: 乙の出来事）"
    assert row["小カテゴリ未決"] == "物語内容: 甲の出来事"


def test_minor_undecided_lists_scenes_and_the_retry_prompt_names_the_choices() -> None:
    scenes = parse_pages_response(_scene_with([]), VOCAB, PAGES) + parse_pages_response(
        {"scenes": [{**_scene_with(["回想"])["scenes"][0], "scene_no": 3}]}, VOCAB, PAGES)
    undecided = minor_undecided(scenes)
    assert undecided == [{"scene_no": 3, "start_page": 5, "end_page": 5, "items": [("method", "回想")]}]
    prompt = build_minor_retry_prompt("作品A", VOCAB, [{"page": 5, "panels": 3}], undecided)
    assert "S3" in prompt and "回想" in prompt and "夢" in prompt
    assert "5 ページ（コマ 3）" in prompt


def test_merge_minor_retry_replaces_only_scenes_that_became_decided() -> None:
    first = parse_pages_response({"scenes": [{**_scene_with(["回想"])["scenes"][0], "scene_no": n}
                                             for n in (2, 3)]}, VOCAB, PAGES)
    decided = parse_pages_response({"scenes": [{**_scene_with(["回想 > 夢"])["scenes"][0], "scene_no": 2}]},
                                   VOCAB, PAGES)
    still = parse_pages_response({"scenes": [{**_scene_with(["回想"])["scenes"][0], "scene_no": 3,
                                              "summary": "別"}]}, VOCAB, PAGES)
    merged = merge_minor_retry(first, decided + still)
    assert merged[0]["links"][0]["method"]["minors"] == ["夢"]
    assert merged[1] == first[1], "決まらなかったシーンは、元の答え（未決の印つき）のまま"
    assert merged[0]["summary"] == first[0]["summary"], "要約は元のまま"


def test_chunk_scenes_groups_whole_scenes_within_the_page_limit() -> None:
    from api.annotator.background_pages import chunk_scenes
    scenes = [{"scene_no": 1, "start_page": 4, "end_page": 9}, {"scene_no": 2, "start_page": 10, "end_page": 12},
              {"scene_no": 3, "start_page": 12, "end_page": 20}, {"scene_no": 4, "start_page": 21, "end_page": 21}]
    chunks = chunk_scenes(scenes, 10)
    assert [[s["scene_no"] for s in c] for c in chunks] == [[1, 2], [3, 4]], "シーンは分けず、ページの数が上限の内にまとめる"
    assert [[s["scene_no"] for s in c] for c in chunk_scenes(scenes[:1], 3)] == [[1]], "上限より長いシーンは 1 つで 1 まとまり"


def test_unify_chains_merges_near_duplicate_names_into_the_most_used_one() -> None:
    from api.annotator.background_pages import unify_chains

    def scene(no, subject, name):
        return {"scene_no": no, "links": [{"subject": subject, "chain_name": name}]}

    scenes = [scene(9, "旅人の男性", "港町を転々とした船旅の日々"),
              scene(10, "山田一郎", "港町を転々とした日々"),
              scene(11, "山田一郎", "港町を転々とした日々"),
              scene(12, "田中花子", "嵐の夜の遭難")]
    unified, merged = unify_chains(scenes)
    assert [(l["subject"], l["chain_name"]) for s in unified for l in s["links"]] == [
        ("山田一郎", "港町を転々とした日々")] * 3 + [("田中花子", "嵐の夜の遭難")]
    assert merged == [{"from": ("旅人の男性", "港町を転々とした船旅の日々"),
                       "to": ("山田一郎", "港町を転々とした日々"), "scenes": [9]}]
    assert scenes[0]["links"][0]["subject"] == "旅人の男性", "元の並びは書き換えない"


# ---- 物語内容の選び直し（背景史を明かす描写手法なのに、物語内容が空のとき） ----

DISCLOSE_VOCAB = {"elements": {**VOCAB["elements"], "method": {
    "majors": ["回想", "明かす"], "minors": {"回想": ["夢"], "明かす": []}}}}


def _link(chain, method=(), content=()):
    return {"subject": "甲", "chain_name": chain, "reason": "", "confidence": 0.5, "evidence": [],
            "content": {"pairs": list(content)}, "method": {"pairs": list(method)},
            "function": {"pairs": []}, "acceptance": {"pairs": []}}


def _scenes(*specs):
    """specs: (scene_no, page, [link, ...])。"""
    data = {"scenes": [{"scene_no": no, "start_page": page, "end_page": page, "summary": "要約",
                        "has_background": True, "links": links} for no, page, links in specs]}
    return parse_pages_response(data, DISCLOSE_VOCAB, PAGES)


def test_content_missing_picks_only_disclosing_links_with_empty_content() -> None:
    scenes = _scenes((1, 4, [_link("甲の過去", ["明かす"], ["甲の出来事 > 甲の一"])]),
                     (2, 5, [_link("甲の過去", ["明かす"]), _link("甲の別の過去", ["回想 > 夢"])]))
    targets = content_missing(scenes, ["明かす"])
    assert targets == [{"scene_no": 2, "start_page": 5, "end_page": 5, "subject": "甲", "chain_name": "甲の過去"}], \
        "物語内容が埋まった行と、明かさない描写手法の行は選び直さない"


def test_chain_content_hints_collect_pairs_used_elsewhere_in_the_same_chain() -> None:
    scenes = _scenes((1, 4, [_link("甲の過去", ["明かす"], ["甲の出来事 > 甲の一"])]),
                     (2, 5, [_link("甲の過去", ["明かす"])]))
    assert chain_content_hints(scenes) == {("甲", "甲の過去"): ["甲の出来事 > 甲の一"]}


def test_content_retry_prompt_names_the_chain_and_the_hints() -> None:
    scenes = _scenes((2, 5, [_link("甲の過去", ["明かす"])]))
    prompt = build_content_retry_prompt("作品A", DISCLOSE_VOCAB, PAGES, content_missing(scenes, ["明かす"]),
                                        {("甲", "甲の過去"): ["甲の出来事 > 甲の一"]})
    assert "S2: 5〜5 ページ" in prompt and "甲「甲の過去」" in prompt
    assert "甲の出来事 > 甲の一" in prompt, "同じ連鎖のほかのシーンで選んだ値を参考に示す"


def test_merge_content_retry_fills_content_or_marks_it_undecided() -> None:
    scenes = _scenes((2, 5, [_link("甲の過去", ["明かす"])]), (3, 5, [_link("甲の過去", ["明かす"])]))
    targets = content_missing(scenes, ["明かす"])
    retried = _scenes((2, 5, [_link("甲の過去", ["明かす"], ["甲の出来事 > 甲の一"])]),
                      (3, 5, [_link("甲の過去", ["明かす"])]))
    merged = merge_content_retry(scenes, targets, retried)
    assert merged[0]["links"][0]["content"] == {"majors": ["甲の出来事"], "minors": ["甲の一"]}
    assert merged[0]["links"][0]["method"] == scenes[0]["links"][0]["method"], "物語内容のほかは元のまま"
    rows = [dict(zip(REVIEW_HEADERS, r)) for r in review_rows("作品A", merged, {})]
    assert rows[0]["小カテゴリ未決"] == ""
    assert rows[1]["物語内容大"] == "" and rows[1]["小カテゴリ未決"] == "物語内容: 未決", "決まらなければ未決と出す"
    assert rows[1]["語彙外"] == ""


# ---- 作中で描かれた出来事の印 ----

def test_schema_and_prompt_ask_whether_the_event_was_depicted_in_the_story() -> None:
    link = build_pages_schema(VOCAB)["properties"]["scenes"]["items"]["properties"]["links"]["items"]
    assert link["properties"]["depicted_in_story"] == {"type": "boolean"}
    assert "depicted_in_story" in link["required"]
    from api.annotator.background_pages import PAGES_SYSTEM_PROMPT
    assert "depicted_in_story" in PAGES_SYSTEM_PROMPT


def test_in_story_mark_is_parsed_shown_in_the_last_column_and_carried_over() -> None:
    data = _scene_with(["回想 > 夢"])
    data["scenes"][0]["links"][0]["depicted_in_story"] = True
    scenes = parse_pages_response(data, VOCAB, PAGES)
    assert scenes[0]["links"][0]["depicted_in_story"] is True
    assert REVIEW_HEADERS[-1] == "作中の出来事", "人の判定などの列の位置を変えないよう、末尾に足す"
    row = dict(zip(REVIEW_HEADERS, review_rows("作品A", scenes, {})[0]))
    assert row["作中の出来事"] == "作中"
    carry = carry_over("第 1 話", scenes)
    assert carry["chains"] == [{"subject": "甲", "chain_name": "甲の過去", "in_story": True}]
    prompt = build_pages_prompt("作品A", VOCAB, [], PAGES, previous=[carry])
    assert "甲: 甲の過去（本編で描かれた出来事）" in prompt


def test_missing_in_story_answer_is_read_as_false() -> None:
    scenes = parse_pages_response(_scene_with(["回想 > 夢"]), VOCAB, PAGES)
    assert scenes[0]["links"][0]["depicted_in_story"] is False
    assert dict(zip(REVIEW_HEADERS, review_rows("作品A", scenes, {})[0]))["作中の出来事"] == ""
    assert carry_over("第 1 話", scenes)["chains"] == [{"subject": "甲", "chain_name": "甲の過去", "in_story": False}]
