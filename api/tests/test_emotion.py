"""感情の語彙解決と書式のテスト。

シートには『主体:感情:客体』の形で書く。主体・客体が複数で感情が同じなら
「&」で結び、複数の感情は「,」で区切る。客体が無ければ末尾のコロンは付けない。

  斉藤&院長:気配り:患者1&患者2,斉藤:不信:院長

書式を AI に直接生成させると区切り文字が揺れる（: と ：、& の前後の空白）。
構造で受け取ってから整形し、感情語は代表語彙へ寄せる。
"""

import pytest

from api.annotator.emotion import (
    EmotionTaxonomy,
    format_emotion,
    format_emotions,
    repair_emotions,
)

TAXONOMY_DICT = {
    "version": "test-v1",
    "emotions": [
        {"representative": "気配り", "synonyms": ["気配り", "気遣い", "心配り"]},
        {"representative": "不信", "synonyms": ["不信", "疑う", "疑念"]},
        {"representative": "喜ぶ", "synonyms": ["喜ぶ", "うれしい", "歓喜"]},
    ],
}


@pytest.fixture()
def taxonomy() -> EmotionTaxonomy:
    return EmotionTaxonomy.from_dict(TAXONOMY_DICT)


class TestEmotionTaxonomy:
    def test_lists_representatives_in_order(self, taxonomy: EmotionTaxonomy) -> None:
        assert taxonomy.representatives == ["気配り", "不信", "喜ぶ"]

    def test_resolves_a_representative_to_itself(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        assert taxonomy.resolve("気配り") == "気配り"

    def test_resolves_a_synonym_to_its_representative(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        assert taxonomy.resolve("気遣い") == "気配り"
        assert taxonomy.resolve("歓喜") == "喜ぶ"

    def test_trims_surrounding_spaces(self, taxonomy: EmotionTaxonomy) -> None:
        assert taxonomy.resolve("  気遣い ") == "気配り"

    def test_returns_none_for_an_unknown_word(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        assert taxonomy.resolve("激おこ") is None
        assert taxonomy.resolve("") is None

    def test_empty_taxonomy_resolves_nothing(self) -> None:
        empty = EmotionTaxonomy.from_dict({"emotions": []})
        assert empty.representatives == []
        assert empty.resolve("気配り") is None


class TestFormatEmotion:
    def test_joins_one_subject_and_one_object(self) -> None:
        assert format_emotion(["斉藤"], "気配り", ["患者1"]) == "斉藤:気配り:患者1"

    def test_joins_multiple_with_ampersand(self) -> None:
        assert format_emotion(
            ["斉藤", "院長"], "気配り", ["患者1", "患者2"]
        ) == "斉藤&院長:気配り:患者1&患者2"

    def test_omits_the_trailing_colon_when_there_is_no_object(self) -> None:
        assert format_emotion(["斉藤"], "喜ぶ", []) == "斉藤:喜ぶ"

    def test_drops_blank_names(self) -> None:
        assert format_emotion(["斉藤", "", "  "], "喜ぶ", [""]) == "斉藤:喜ぶ"

    def test_removes_duplicates_keeping_order(self) -> None:
        assert format_emotion(
            ["斉藤", "院長", "斉藤"], "不信", ["院長", "院長"]
        ) == "斉藤&院長:不信:院長"

    def test_returns_empty_without_a_subject(self) -> None:
        """主体がなければ感情の記述は成り立たない。"""
        assert format_emotion([], "喜ぶ", ["院長"]) == ""

    def test_returns_empty_without_an_emotion(self) -> None:
        assert format_emotion(["斉藤"], "", ["院長"]) == ""


class TestFormatEmotions:
    def test_joins_entries_with_a_comma(self) -> None:
        assert format_emotions([
            {"subjects": ["斉藤"], "emotion": "気配り", "objects": ["患者1"]},
            {"subjects": ["斉藤"], "emotion": "不信", "objects": ["院長"]},
        ]) == "斉藤:気配り:患者1,斉藤:不信:院長"

    def test_skips_entries_that_cannot_be_written(self) -> None:
        assert format_emotions([
            {"subjects": [], "emotion": "喜ぶ", "objects": []},
            {"subjects": ["斉藤"], "emotion": "喜ぶ", "objects": []},
        ]) == "斉藤:喜ぶ"

    def test_removes_duplicate_entries(self) -> None:
        assert format_emotions([
            {"subjects": ["斉藤"], "emotion": "喜ぶ", "objects": []},
            {"subjects": ["斉藤"], "emotion": "喜ぶ", "objects": []},
        ]) == "斉藤:喜ぶ"

    def test_empty_input_becomes_empty_text(self) -> None:
        """感情が読み取れない場合は空欄にする。"""
        assert format_emotions([]) == ""
        assert format_emotions(None) == ""


class TestRepairEmotions:
    def test_maps_synonyms_to_representatives(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        text = repair_emotions(
            [{"subjects": ["斉藤"], "emotion": "気遣い", "objects": ["患者1"]}],
            taxonomy, ["斉藤", "患者1"],
        )
        assert text == "斉藤:気配り:患者1"

    def test_drops_emotions_outside_the_taxonomy(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        """体系に無い感情は捨てる。勝手な語を残すと集計できない。"""
        text = repair_emotions(
            [
                {"subjects": ["斉藤"], "emotion": "激おこ", "objects": []},
                {"subjects": ["斉藤"], "emotion": "喜ぶ", "objects": []},
            ],
            taxonomy, ["斉藤"],
        )
        assert text == "斉藤:喜ぶ"

    def test_normalizes_person_names_against_the_roster(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        """「斉藤さん」は名簿の「斉藤」へ寄せる。"""
        text = repair_emotions(
            [{"subjects": ["斉藤さん"], "emotion": "喜ぶ", "objects": []}],
            taxonomy, ["斉藤"],
        )
        assert text == "斉藤:喜ぶ"

    def test_accepts_a_missing_objects_key(self, taxonomy: EmotionTaxonomy) -> None:
        text = repair_emotions(
            [{"subjects": ["斉藤"], "emotion": "喜ぶ"}], taxonomy, []
        )
        assert text == "斉藤:喜ぶ"

    def test_empty_input_becomes_empty_text(self, taxonomy: EmotionTaxonomy) -> None:
        assert repair_emotions([], taxonomy, []) == ""
        assert repair_emotions(None, taxonomy, []) == ""


class TestSchemaAndPromptWiring:
    """スキーマとプロンプトに感情が載ることの確認。"""

    def test_emotion_is_closed_by_enum(self, taxonomy: EmotionTaxonomy) -> None:
        """代表語彙は73語で上限225に収まるため選択肢で閉じられる。"""
        from api.annotator.taxonomy import Taxonomy
        from api.annotator.vlm import _build_schema

        schema = _build_schema(
            Taxonomy.from_dict({
                "version": "t", "categories": [
                    {"domain": "存在", "mid": "到来", "subs": ["初出"]}
                ],
            }),
            taxonomy,
        )
        scene = schema["properties"]["scenes"]["items"]["properties"]
        entry = scene["emotions"]["items"]["properties"]
        assert entry["emotion"]["enum"] == ["気配り", "不信", "喜ぶ"]

    def test_emotion_fields_are_absent_without_a_taxonomy(self) -> None:
        """語彙が無いと選択肢を作れないので、項目自体を要求しない。"""
        from api.annotator.taxonomy import Taxonomy
        from api.annotator.vlm import _build_schema

        schema = _build_schema(
            Taxonomy.from_dict({
                "version": "t", "categories": [
                    {"domain": "存在", "mid": "到来", "subs": ["初出"]}
                ],
            }),
            EmotionTaxonomy.from_dict({"emotions": []}),
        )
        scene = schema["properties"]["scenes"]["items"]
        assert "emotions" not in scene["properties"]
        assert "emotions" not in scene["required"]

    def test_characters_are_always_required(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        from api.annotator.taxonomy import Taxonomy
        from api.annotator.vlm import _build_schema

        schema = _build_schema(
            Taxonomy.from_dict({
                "version": "t", "categories": [
                    {"domain": "存在", "mid": "到来", "subs": ["初出"]}
                ],
            }),
            taxonomy,
        )
        required = schema["properties"]["scenes"]["items"]["required"]
        assert "characters" in required
        assert "panel_characters" in required

    def test_vocabulary_text_lists_synonyms(
        self, taxonomy: EmotionTaxonomy
    ) -> None:
        """類義語彙は、どの代表語彙を選ぶかの手がかりとして載せる。"""
        from api.annotator.vlm import _emotion_text

        text = _emotion_text(taxonomy)
        assert "気配り（気遣い, 心配り）" in text
        assert "不信（疑う, 疑念）" in text
