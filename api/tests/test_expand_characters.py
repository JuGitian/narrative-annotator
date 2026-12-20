"""登場人物と感情のコマ単位展開のテスト。

シーン単位の値（シーンの登場人物・シーンの感情）は同一シーンの全コマに
複製する。コマ単位の値（コマの登場人物・コマの感情）はコマごとに異なる。

読み取れなかった場合は空欄にする（「不明」のような値を置かない）。
"""

from api.annotator.emotion import EmotionTaxonomy
from api.annotator.expand import PanelRef, expand_scenes_to_panels
from api.annotator.taxonomy import Taxonomy

TAXONOMY = Taxonomy.from_dict({
    "version": "t1",
    "categories": [{"domain": "存在", "mid": "到来", "subs": ["初出"]}],
})

EMOTIONS = EmotionTaxonomy.from_dict({
    "version": "e1",
    "emotions": [
        {"representative": "気配り", "synonyms": ["気配り", "気遣い"]},
        {"representative": "喜ぶ", "synonyms": ["喜ぶ", "うれしい"]},
    ],
})

PANELS = [
    PanelRef(panel_id="p001-aaaa", koma=1, page=1),
    PanelRef(panel_id="p001-bbbb", koma=2, page=1),
    PanelRef(panel_id="p001-cccc", koma=3, page=1),
]


def _scene(**overrides) -> dict:
    scene = {
        "scene": 1,
        "panel_numbers": [1, 2],
        "summary": "診察の場面",
        "subject": "斉藤",
        "mid_category": "到来",
        "sub_category": "初出",
        "object": "",
        "reason": "初登場",
        "confidence": 0.9,
    }
    scene.update(overrides)
    return scene


def _expand(scenes: list[dict]) -> list[dict]:
    return expand_scenes_to_panels(scenes, PANELS, TAXONOMY, EMOTIONS)


class TestSceneCharacters:
    def test_is_copied_to_every_panel_of_the_scene(self) -> None:
        rows = _expand([_scene(characters=["斉藤", "患者1"])])
        assert rows[0]["scene_characters"] == "斉藤,患者1"
        assert rows[1]["scene_characters"] == "斉藤,患者1"

    def test_is_empty_for_panels_outside_the_scene(self) -> None:
        rows = _expand([_scene(characters=["斉藤"])])
        assert rows[2]["scene_characters"] == ""

    def test_is_empty_when_not_provided(self) -> None:
        assert _expand([_scene()])[0]["scene_characters"] == ""

    def test_removes_duplicates(self) -> None:
        rows = _expand([_scene(characters=["斉藤", "斉藤", "患者1"])])
        assert rows[0]["scene_characters"] == "斉藤,患者1"


class TestPanelCharacters:
    def test_differs_per_panel(self) -> None:
        rows = _expand([_scene(panel_characters=[
            {"panel": 1, "characters": ["斉藤"]},
            {"panel": 2, "characters": ["斉藤", "患者1"]},
        ])])
        assert rows[0]["panel_characters"] == "斉藤"
        assert rows[1]["panel_characters"] == "斉藤,患者1"

    def test_is_empty_when_the_panel_has_nobody(self) -> None:
        """人物が描かれていないコマは空欄にする。"""
        rows = _expand([_scene(panel_characters=[
            {"panel": 1, "characters": ["斉藤"]},
        ])])
        assert rows[1]["panel_characters"] == ""

    def test_ignores_unknown_panel_numbers(self) -> None:
        rows = _expand([_scene(panel_characters=[
            {"panel": 99, "characters": ["幽霊"]},
        ])])
        assert all(row["panel_characters"] == "" for row in rows)


class TestSceneEmotions:
    def test_is_copied_to_every_panel_of_the_scene(self) -> None:
        rows = _expand([_scene(emotions=[
            {"subjects": ["斉藤"], "emotion": "気配り", "objects": ["患者1"]},
        ])])
        assert rows[0]["scene_emotions"] == "斉藤:気配り:患者1"
        assert rows[1]["scene_emotions"] == "斉藤:気配り:患者1"

    def test_maps_synonyms_to_representatives(self) -> None:
        rows = _expand([_scene(emotions=[
            {"subjects": ["斉藤"], "emotion": "気遣い", "objects": []},
        ])])
        assert rows[0]["scene_emotions"] == "斉藤:気配り"

    def test_drops_emotions_outside_the_taxonomy(self) -> None:
        rows = _expand([_scene(emotions=[
            {"subjects": ["斉藤"], "emotion": "激おこ", "objects": []},
        ])])
        assert rows[0]["scene_emotions"] == ""

    def test_joins_multiple_with_a_comma(self) -> None:
        rows = _expand([_scene(emotions=[
            {"subjects": ["斉藤"], "emotion": "気配り", "objects": ["患者1"]},
            {"subjects": ["患者1"], "emotion": "喜ぶ", "objects": []},
        ])])
        assert rows[0]["scene_emotions"] == "斉藤:気配り:患者1,患者1:喜ぶ"


class TestPanelEmotions:
    def test_differs_per_panel(self) -> None:
        rows = _expand([_scene(panel_emotions=[
            {"panel": 1, "emotions": [
                {"subjects": ["斉藤"], "emotion": "気配り", "objects": ["患者1"]}
            ]},
            {"panel": 2, "emotions": [
                {"subjects": ["患者1"], "emotion": "喜ぶ", "objects": []}
            ]},
        ])])
        assert rows[0]["panel_emotions"] == "斉藤:気配り:患者1"
        assert rows[1]["panel_emotions"] == "患者1:喜ぶ"

    def test_is_empty_when_the_panel_has_none(self) -> None:
        rows = _expand([_scene(panel_emotions=[
            {"panel": 1, "emotions": [
                {"subjects": ["斉藤"], "emotion": "喜ぶ", "objects": []}
            ]},
        ])])
        assert rows[1]["panel_emotions"] == ""


class TestUnassignedPanels:
    def test_all_new_fields_are_empty(self) -> None:
        rows = _expand([_scene()])
        assert rows[2]["scene_characters"] == ""
        assert rows[2]["panel_characters"] == ""
        assert rows[2]["scene_emotions"] == ""
        assert rows[2]["panel_emotions"] == ""
