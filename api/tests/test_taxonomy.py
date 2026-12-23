"""物語構造カテゴリ体系とスキーマ生成のテスト。

研究室のカテゴリ定義そのものはリポジトリに含めない（独自資産）ため、
テストは架空の小さな体系で行う。
"""

import json

import pytest

from api.annotator.taxonomy import Taxonomy, build_annotation_schema

FIXTURE = {
    "version": "test-v1",
    "categories": [
        {"domain": "領域甲", "mid": "到来", "subs": ["初出", "再来"]},
        {"domain": "領域乙", "mid": "離脱", "subs": ["消失", "分離"]},
        {"domain": "領域丙", "mid": "衝突", "subs": ["口論", "非難"]},
    ],
}


@pytest.fixture()
def taxonomy() -> Taxonomy:
    return Taxonomy.from_dict(FIXTURE)


class TestTaxonomy:
    def test_lists_mid_categories_in_order(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.mid_categories == ["到来", "離脱", "衝突"]

    def test_lists_all_sub_categories(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.sub_categories == ["初出", "再来", "消失", "分離", "口論", "非難"]

    def test_subs_of_returns_children(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.subs_of("到来") == ["初出", "再来"]

    def test_subs_of_unknown_mid_is_empty(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.subs_of("存在しない") == []

    def test_mid_of_finds_the_parent(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.mid_of("消失") == "離脱"

    def test_mid_of_unknown_sub_is_none(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.mid_of("存在しない") is None

    def test_domain_of_finds_the_domain(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.domain_of("衝突") == "領域丙"

    def test_is_valid_pair_checks_parent_child(self, taxonomy: Taxonomy) -> None:
        assert taxonomy.is_valid_pair("離脱", "消失") is True
        # 小カテゴリは実在するが親が違う。集計が壊れるので弾く必要がある
        assert taxonomy.is_valid_pair("到来", "消失") is False
        assert taxonomy.is_valid_pair("到来", "存在しない") is False

    def test_rejects_duplicate_sub_categories(self) -> None:
        """小カテゴリが重複すると親を一意に決められない。"""
        broken = {
            "version": "x",
            "categories": [
                {"domain": "A", "mid": "M1", "subs": ["同じ"]},
                {"domain": "B", "mid": "M2", "subs": ["同じ"]},
            ],
        }
        with pytest.raises(ValueError, match="同じ"):
            Taxonomy.from_dict(broken)

    def test_rejects_empty_taxonomy(self) -> None:
        with pytest.raises(ValueError):
            Taxonomy.from_dict({"version": "x", "categories": []})

    def test_loads_from_file(self, tmp_path) -> None:
        path = tmp_path / "taxonomy.json"
        path.write_text(json.dumps(FIXTURE, ensure_ascii=False), encoding="utf-8")
        assert Taxonomy.load(path).mid_categories == ["到来", "離脱", "衝突"]


class TestBuildAnnotationSchema:
    def test_categories_are_closed_by_enum(self, taxonomy: Taxonomy) -> None:
        """自由生成を許すと表記ゆれが出るため、選択肢を enum で閉じる。"""
        schema = build_annotation_schema(taxonomy, characters=["斉藤", "出世畑"])
        props = schema["properties"]
        assert props["mid_category"]["enum"] == ["到来", "離脱", "衝突"]
        assert "消失" in props["sub_category"]["enum"]

    def test_characters_are_closed_with_unknown_option(
        self, taxonomy: Taxonomy
    ) -> None:
        """名簿外の人物が出たときの逃げ道を必ず用意する。"""
        schema = build_annotation_schema(taxonomy, characters=["斉藤"])
        assert schema["properties"]["subject"]["enum"] == ["斉藤", "不明"]

    def test_object_allows_empty(self, taxonomy: Taxonomy) -> None:
        """目的語は無いシーンがあるため空を許す。"""
        assert "" in build_annotation_schema(
            taxonomy, characters=["斉藤"]
        )["properties"]["object"]["enum"]

    def test_requires_confidence_and_reason(self, taxonomy: Taxonomy) -> None:
        schema = build_annotation_schema(taxonomy, characters=["斉藤"])
        assert "confidence" in schema["required"]
        assert "reason" in schema["required"]

    def test_empty_character_list_still_offers_unknown(
        self, taxonomy: Taxonomy
    ) -> None:
        """名簿が未作成でも動くこと（初回実行では名簿が無い）。"""
        schema = build_annotation_schema(taxonomy, characters=[])
        assert schema["properties"]["subject"]["enum"] == ["不明"]


class TestCategoryNotes:
    """分析者の判断の目安（注記）を AI に渡す（12/24 の仮の評価で、意味の取り違えが
    最も多かったため）。注記は中カテゴリ・小カテゴリの名前に付ける。"""

    def test_mid_note_in_entry_is_kept(self) -> None:
        taxonomy = Taxonomy.from_dict({
            "version": "t",
            "categories": [{"domain": "甲", "mid": "到来", "subs": ["初出"], "note": "敵は含めない"}],
        })
        assert taxonomy.notes == {"到来": "敵は含めない"}

    def test_top_level_notes_for_mid_and_sub(self) -> None:
        taxonomy = Taxonomy.from_dict({**FIXTURE, "notes": {"消失": "人物が物語から去る", "衝突": "言葉の争い"}})
        assert taxonomy.notes == {"消失": "人物が物語から去る", "衝突": "言葉の争い"}

    def test_notes_for_unknown_names_and_blank_text_are_dropped(self) -> None:
        taxonomy = Taxonomy.from_dict({**FIXTURE, "notes": {"架空": "x", "初出": "  "}})
        assert taxonomy.notes == {}

    def test_no_notes_by_default(self) -> None:
        assert Taxonomy.from_dict(FIXTURE).notes == {}

    def test_notes_appear_in_the_prompt(self) -> None:
        from api.annotator.vlm import _taxonomy_text

        text = _taxonomy_text(Taxonomy.from_dict({**FIXTURE, "notes": {"消失": "人物が物語から去る"}}))
        assert "【判断の目安】" in text
        assert "- 消失: 人物が物語から去る" in text

    def test_prompt_has_no_notes_section_without_notes(self) -> None:
        from api.annotator.vlm import _taxonomy_text

        assert "【判断の目安】" not in _taxonomy_text(Taxonomy.from_dict(FIXTURE))
