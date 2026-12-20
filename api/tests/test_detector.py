"""検出結果 → 正規化パネルへの変換テスト。

YOLO 推論そのものは重いので単体テストせず（Day 2 の実データ検証で確認）、
推論結果をパネルに変換する純粋関数のみをテストする（CLAUDE.md の方針）。
"""

import pytest

from api.detector import DetectedPanel, results_to_panels


class TestResultsToPanels:
    def test_converts_xyxy_to_normalized_bbox(self) -> None:
        panels = results_to_panels(
            xyxy_boxes=[(100, 200, 300, 600)],
            confs=[0.94],
            width=1000,
            height=2000,
        )
        assert panels == [
            DetectedPanel(bbox=(0.1, 0.1, 0.2, 0.2), conf=0.94),
        ]

    def test_conf_rounded_to_four_decimals(self) -> None:
        panels = results_to_panels(
            xyxy_boxes=[(0, 0, 500, 500)],
            confs=[0.987654321],
            width=1000,
            height=1000,
        )
        assert panels[0].conf == 0.9877

    def test_filters_below_conf_threshold(self) -> None:
        """閾値未満の検出は除外する（既定 0.25）。"""
        panels = results_to_panels(
            xyxy_boxes=[(0, 0, 500, 500), (500, 500, 900, 900)],
            confs=[0.9, 0.1],
            width=1000,
            height=1000,
        )
        assert len(panels) == 1
        assert panels[0].conf == 0.9

    def test_custom_threshold(self) -> None:
        panels = results_to_panels(
            xyxy_boxes=[(0, 0, 500, 500)],
            confs=[0.1],
            width=1000,
            height=1000,
            conf_threshold=0.05,
        )
        assert len(panels) == 1

    def test_skips_degenerate_boxes(self) -> None:
        """幅・高さゼロの壊れた検出はスキップし、残りは生かす。"""
        panels = results_to_panels(
            xyxy_boxes=[(100, 100, 100, 600), (0, 0, 500, 500)],
            confs=[0.9, 0.8],
            width=1000,
            height=1000,
        )
        assert len(panels) == 1
        assert panels[0].conf == 0.8

    def test_empty_input(self) -> None:
        assert results_to_panels([], [], width=1000, height=1000) == []

    def test_mismatched_lengths_raise(self) -> None:
        with pytest.raises(ValueError):
            results_to_panels(
                xyxy_boxes=[(0, 0, 10, 10)],
                confs=[0.9, 0.8],
                width=100,
                height=100,
            )
