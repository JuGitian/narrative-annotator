"""被覆率（page coverage）算出のテスト。

被覆率 = Σコマ面積 / ページ面積。bbox は正規化 0〜1 の (x, y, w, h)。
検出漏れの検知に使う指標で、pages シートの coverage 列に入る。
"""

import pytest

from api.quality import page_coverage


class TestPageCoverage:
    def test_empty_page_is_zero(self) -> None:
        """コマが1つも無いページの被覆率は 0.0。"""
        assert page_coverage([]) == 0.0

    def test_full_page_single_panel(self) -> None:
        """ページ全面を覆う1コマなら 1.0。"""
        assert page_coverage([(0.0, 0.0, 1.0, 1.0)]) == 1.0

    def test_sum_of_disjoint_panels(self) -> None:
        """互いに重ならないコマは面積の単純和。"""
        # 上半分・下半分の半々で 0.25 + 0.25 = 0.5
        bboxes = [(0.0, 0.0, 0.5, 0.5), (0.5, 0.5, 0.5, 0.5)]
        assert page_coverage(bboxes) == pytest.approx(0.5)

    def test_typical_manga_page(self) -> None:
        """典型的な値（4割×2コマ）で 0.8 前後になる。"""
        bboxes = [(0.0, 0.0, 1.0, 0.4), (0.0, 0.5, 1.0, 0.4)]
        assert page_coverage(bboxes) == pytest.approx(0.8)

    def test_clamped_to_one(self) -> None:
        """コマが重なって合計が1を超えても 1.0 に丸める。"""
        bboxes = [(0.0, 0.0, 1.0, 0.8), (0.0, 0.2, 1.0, 0.8)]
        assert page_coverage(bboxes) == 1.0

    @pytest.mark.parametrize(
        "bad_bbox",
        [
            (-0.1, 0.0, 0.5, 0.5),  # x が負
            (0.0, 0.0, 1.2, 0.5),  # w が 1 超
            (0.0, 0.0, -0.5, 0.5),  # w が負
            (0.8, 0.0, 0.5, 0.5),  # x + w が 1 超
        ],
    )
    def test_rejects_out_of_range_bbox(self, bad_bbox: tuple) -> None:
        """正規化範囲(0〜1)を外れた bbox は ValueError。"""
        with pytest.raises(ValueError):
            page_coverage([bad_bbox])
