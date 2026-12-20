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
