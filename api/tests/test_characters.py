"""登場人物の選択肢生成のテスト。

名簿が空だと主語の選択肢が「不明」しか無く、全シーンが不明になる。
名前が分からない人物にも一意な識別子（男性1・医師1 など）を割り当て、
「誰が誰に」の区別だけは保てるようにする。
"""

import pytest

from api.annotator.people import (
    PERSON_KINDS,
    build_person_options,
    collect_new_characters,
    normalize_person,
)


class TestBuildPersonOptions:
    def test_known_characters_come_first(self) -> None:
        options = build_person_options(["斉藤", "院長"])
        assert options[0] == "斉藤"
        assert options[1] == "院長"

    def test_adds_generic_identifiers_when_name_is_unknown(self) -> None:
        """名前が分からなくても人物を区別できる識別子を用意する。"""
        options = build_person_options([])
        assert "男性1" in options
        assert "女性1" in options
        assert "医師1" in options
        assert "患者1" in options

    def test_generic_identifiers_are_numbered(self) -> None:
        """同じ種別の別人を区別できるよう複数用意する。"""
        options = build_person_options([], slots_per_kind=3)
        for number in (1, 2, 3):
            assert f"男性{number}" in options
        assert "男性4" not in options

    def test_unknown_is_the_last_resort(self) -> None:
        """どうしても判別できない場合の逃げ道は残す。"""
        assert build_person_options(["斉藤"])[-1] == "不明"

    def test_no_duplicates(self) -> None:
        """名簿に識別子と同じ名前があっても重複させない。"""
        options = build_person_options(["医師1", "斉藤"])
        assert len(options) == len(set(options))

    def test_stays_within_the_enum_limit(self) -> None:
        """Vertex AI の enum 上限（225）を超えない。"""
        options = build_person_options([f"人物{i}" for i in range(100)])
        assert len(options) <= 225

    @pytest.mark.parametrize("kind", ["男性", "女性", "医師", "患者"])
    def test_covers_the_expected_kinds(self, kind: str) -> None:
        assert kind in PERSON_KINDS


class TestNormalizePerson:
    """表記ゆれを既知の名前に寄せる。

    名簿を用意せずに運用するため、モデルが返した名前がそのまま名簿に
    なる。同じ人物が「斉藤」「斉藤さん」と揺れると別人として集計されて
    しまうので、既知の名前に寄せてから記録する。
    """

    def test_keeps_a_new_name_as_is(self) -> None:
        assert normalize_person("斉藤", []) == "斉藤"

    def test_trims_surrounding_spaces(self) -> None:
        assert normalize_person("  斉藤 ", []) == "斉藤"

    def test_matches_an_existing_name_exactly(self) -> None:
        assert normalize_person("斉藤", ["斉藤", "院長"]) == "斉藤"

    def test_drops_honorifics_when_the_base_name_is_known(self) -> None:
        assert normalize_person("斉藤さん", ["斉藤"]) == "斉藤"
        assert normalize_person("斉藤先生", ["斉藤"]) == "斉藤"

    def test_keeps_honorifics_when_the_base_name_is_unknown(self) -> None:
        """名簿に無いなら勝手に削らない（「お母さん」は敬称ではない）。"""
        assert normalize_person("お母さん", []) == "お母さん"

    def test_empty_becomes_empty(self) -> None:
        assert normalize_person("", ["斉藤"]) == ""
        assert normalize_person("   ", []) == ""


class TestCollectNewCharacters:
    """名簿に無い名前だけを抜き出す（_characters への追記用）。"""

    def test_returns_names_not_in_the_roster(self) -> None:
        assert collect_new_characters(["斉藤", "院長"], ["斉藤"]) == ["院長"]

    def test_removes_duplicates_keeping_order(self) -> None:
        assert collect_new_characters(["院長", "看護師1", "院長"], []) == [
            "院長", "看護師1"
        ]

    def test_excludes_unknown_and_blank(self) -> None:
        """「不明」は人物名ではないので名簿に入れない。"""
        assert collect_new_characters(["不明", "", "  ", "斉藤"], []) == ["斉藤"]

    def test_excludes_names_already_known_after_normalization(self) -> None:
        assert collect_new_characters(["斉藤さん"], ["斉藤"]) == []
