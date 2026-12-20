"""bbox 座標変換のテスト。

YOLO の出力（ピクセル xyxy）を、シート・API 契約で使う
正規化 0〜1 の (x, y, w, h) に変換する。座標変換はバグの温床なので
必ず単体テストを書く（CLAUDE.md）。
"""

import pytest

from api.bbox import xyxy_to_normalized


class TestXyxyToNormalized:
    def test_basic_conversion(self) -> None:
        """左上 (100,200)〜右下 (300,600)、画像 1000x2000 → (0.1, 0.1, 0.2, 0.2)。"""
        result = xyxy_to_normalized((100, 200, 300, 600), width=1000, height=2000)
        assert result == pytest.approx((0.1, 0.1, 0.2, 0.2))

    def test_full_image(self) -> None:
        result = xyxy_to_normalized((0, 0, 1654, 2339), width=1654, height=2339)
        assert result == pytest.approx((0.0, 0.0, 1.0, 1.0))

    def test_clamps_coordinates_outside_image(self) -> None:
        """画像外にはみ出た検出結果は画像内に切り詰める。"""
        result = xyxy_to_normalized((-50, -20, 1100, 2100), width=1000, height=2000)
        assert result == pytest.approx((0.0, 0.0, 1.0, 1.0))

    def test_rounded_to_four_decimals(self) -> None:
        """シートに載せる値は4桁丸め（読みやすさと十分な精度の両立）。"""
        result = xyxy_to_normalized((1, 1, 999, 1999), width=1000, height=2000)
        assert result == (0.001, 0.0005, 0.998, 0.999)

    @pytest.mark.parametrize(
        "bad_xyxy",
        [
            (300, 200, 100, 600),  # x1 > x2
            (100, 600, 300, 200),  # y1 > y2
            (100, 200, 100, 600),  # 幅ゼロ
        ],
    )
    def test_rejects_degenerate_boxes(self, bad_xyxy: tuple) -> None:
        with pytest.raises(ValueError):
            xyxy_to_normalized(bad_xyxy, width=1000, height=2000)

    @pytest.mark.parametrize("bad_size", [(0, 100), (100, 0), (-1, 100)])
    def test_rejects_non_positive_image_size(self, bad_size: tuple) -> None:
        with pytest.raises(ValueError):
            xyxy_to_normalized((0, 0, 10, 10), width=bad_size[0], height=bad_size[1])
