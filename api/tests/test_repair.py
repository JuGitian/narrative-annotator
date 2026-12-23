"""モデル出力のカテゴリ補正のテスト。

小カテゴリは enum で閉じられない（Vertex の enum 上限225に対して体系は
227個）ため、受け取った値を検証・補正する。小カテゴリ名は体系全体で
一意なので、値が正しければ親の中カテゴリは一意に定まる。
"""

import pytest

from api.annotator.repair import CategoryStatus, repair_scene_categories
from api.annotator.taxonomy import Taxonomy

TAXONOMY = Taxonomy.from_dict({
    "version": "test-v1",
    "categories": [
        {"domain": "領域甲", "mid": "到来", "subs": ["初出", "再来"]},
        {"domain": "領域乙", "mid": "離脱", "subs": ["消失", "分離"]},
        {"domain": "領域丙", "mid": "関係悪化(人間関係)", "subs": ["口論", "非難"]},
    ],
})


def scene(mid: str, sub: str) -> dict:
    return {"mid_category": mid, "sub_category": sub}


class TestRepairSceneCategories:
    def test_correct_pair_is_left_untouched(self) -> None:
        result = repair_scene_categories(scene("離脱", "消失"), TAXONOMY)
        assert result["mid_category"] == "離脱"
        assert result["sub_category"] == "消失"
        assert result["category_status"] == CategoryStatus.OK

    def test_wrong_parent_is_corrected_from_the_sub(self) -> None:
        """小カテゴリが正しければ親は一意に決まるので、親の方を直す。"""
        result = repair_scene_categories(scene("到来", "消失"), TAXONOMY)
        assert result["mid_category"] == "離脱"
        assert result["category_status"] == CategoryStatus.MID_CORRECTED

    def test_spacing_and_width_differences_are_absorbed(self) -> None:
        """全角・半角や空白の違いで弾かない。"""
        result = repair_scene_categories(
            scene("関係悪化（人間関係）", " 非難 "), TAXONOMY
        )
        assert result["sub_category"] == "非難"
        assert result["mid_category"] == "関係悪化(人間関係)"
        assert result["category_status"] == CategoryStatus.NORMALIZED

    def test_unknown_sub_is_flagged_and_confidence_dropped(self) -> None:
        """体系に無い小カテゴリは人手確認に回す。"""
        original = {"mid_category": "離脱", "sub_category": "存在しない値",
                    "confidence": 0.9}
        result = repair_scene_categories(original, TAXONOMY)
        assert result["category_status"] == CategoryStatus.INVALID
        # 検証を通らなかった判断を高確信のままにすると人手確認から漏れる
        assert result["confidence"] < 0.9

    def test_unknown_sub_keeps_the_original_values_for_review(self) -> None:
        result = repair_scene_categories(
            scene("離脱", "存在しない値"), TAXONOMY
        )
        assert result["sub_category"] == "存在しない値"

    @pytest.mark.parametrize("missing", ["mid_category", "sub_category"])
    def test_missing_field_is_invalid(self, missing: str) -> None:
        broken = scene("離脱", "消失")
        del broken[missing]
        assert repair_scene_categories(broken, TAXONOMY)["category_status"] == (
            CategoryStatus.INVALID
        )

    def test_does_not_mutate_the_input(self) -> None:
        original = scene("到来", "消失")
        repair_scene_categories(original, TAXONOMY)
        assert original["mid_category"] == "到来"


class TestSimilarSubRepair:
    """体系の語に近い言い間違いを、同じ中カテゴリの中で直す（12/24 の仮の評価で
    要確認の多くがこの型だったため）。直したものは確信度を抑えて人手確認に残す。"""

    TAX = Taxonomy.from_dict({
        "version": "test-v1",
        "categories": [
            {"domain": "甲", "mid": "探査", "subs": ["地形調査", "資料調査"]},
            {"domain": "乙", "mid": "開示", "subs": ["資料公開", "世界設定の開示"]},
            {"domain": "丙", "mid": "宣言", "subs": ["決意表明", "目標掲示"]},
        ],
    })

    def test_near_miss_in_the_same_mid_is_corrected(self) -> None:
        result = repair_scene_categories(
            {"mid_category": "探査", "sub_category": "地形の調査", "confidence": 0.9}, self.TAX
        )
        assert result["sub_category"] == "地形調査"
        assert result["mid_category"] == "探査"
        assert result["category_status"] == CategoryStatus.SIMILAR

    def test_similar_correction_caps_confidence(self) -> None:
        result = repair_scene_categories(
            {"mid_category": "探査", "sub_category": "地形の調査", "confidence": 0.9}, self.TAX
        )
        assert result["confidence"] <= 0.6

    def test_prefers_the_sub_of_the_given_mid(self) -> None:
        # 「世界的情報の開示」は別の中カテゴリの語にも近いが、モデルが選んだ中カテゴリを優先する
        result = repair_scene_categories(
            {"mid_category": "開示", "sub_category": "世界的情報の開示"}, self.TAX
        )
        assert result["sub_category"] == "世界設定の開示"

    def test_mid_name_as_sub_is_not_guessed(self) -> None:
        # 中カテゴリ名をそのまま書いたものは、どの小カテゴリか決められないので直さない
        result = repair_scene_categories(
            {"mid_category": "宣言", "sub_category": "宣言", "confidence": 0.9}, self.TAX
        )
        assert result["category_status"] == CategoryStatus.INVALID
        assert result["confidence"] <= 0.3

    def test_dissimilar_value_stays_invalid(self) -> None:
        result = repair_scene_categories(
            {"mid_category": "探査", "sub_category": "回り道"}, self.TAX
        )
        assert result["category_status"] == CategoryStatus.INVALID

    def test_ambiguous_candidates_stay_invalid(self) -> None:
        # 同じくらい近い候補が2つあれば、決めつけない
        result = repair_scene_categories(
            {"mid_category": "探査", "sub_category": "調査"}, self.TAX
        )
        assert result["category_status"] == CategoryStatus.INVALID
