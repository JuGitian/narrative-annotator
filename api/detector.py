"""コマ検出（YOLO 推論ラッパー）。

モデル: Manga109-s で学習された YOLO（Ultralytics / AGPL-3.0）。
モデルカードで Manga109-s 由来であることを確認済みのモデルのみ使う
（無印 Manga109 学習モデルは不可。docs/LICENSE_AUDIT.md §2）。
重みはリポジトリに含めず、MODEL_PATH 環境変数でパスを渡す。
"""

import os
from collections.abc import Sequence
from dataclasses import dataclass

from PIL import Image

from api.bbox import NormalizedBbox, Xyxy, xyxy_to_normalized

# 既定の信頼度閾値。これ未満の検出はノイズとして捨てる
DEFAULT_CONF_THRESHOLD = 0.25

# 採用モデルのクラス: {0: 'frame', 1: 'text'}。コマ検出では frame のみ使う
PANEL_CLASS_ID = 0


@dataclass(frozen=True)
class DetectedPanel:
    """検出された1コマ。

    Attributes:
        bbox: 正規化 0〜1 の (x, y, w, h)。
        conf: 検出信頼度（0〜1、4桁丸め）。
    """

    bbox: NormalizedBbox
    conf: float


def results_to_panels(
    xyxy_boxes: Sequence[Xyxy],
    confs: Sequence[float],
    width: int,
    height: int,
    conf_threshold: float = DEFAULT_CONF_THRESHOLD,
) -> list[DetectedPanel]:
    """推論結果（ピクセル xyxy + conf）を正規化パネルに変換する。

    閾値未満の検出は除外し、幅・高さが潰れた壊れた box はスキップする。

    Args:
        xyxy_boxes: ピクセル座標 (x1, y1, x2, y2) の列。
        confs: 各 box の信頼度。xyxy_boxes と同じ長さ。
        width: 元画像の幅 px。
        height: 元画像の高さ px。
        conf_threshold: この値未満の検出を捨てる。

    Returns:
        DetectedPanel のリスト（入力順）。

    Raises:
        ValueError: xyxy_boxes と confs の長さが一致しない場合。
    """
    if len(xyxy_boxes) != len(confs):
        raise ValueError(
            f"boxes and confs length mismatch: {len(xyxy_boxes)} != {len(confs)}"
        )

    panels: list[DetectedPanel] = []
    for xyxy, conf in zip(xyxy_boxes, confs):
        if conf < conf_threshold:
            continue
        try:
            bbox = xyxy_to_normalized(xyxy, width=width, height=height)
        except ValueError:
            # 幅・高さゼロなど壊れた検出はこのコマだけ捨てる
            continue
        panels.append(DetectedPanel(bbox=bbox, conf=round(conf, 4)))
    return panels


class PanelDetector:
    """YOLO によるコマ検出器。モデルは初回推論時に遅延ロードする。"""

    def __init__(self, model_path: str | None = None) -> None:
        """検出器を初期化する。

        Args:
            model_path: 重みファイル（.pt）のパス。None なら環境変数
                MODEL_PATH を使う。
        """
        self._model_path = model_path or os.environ.get("MODEL_PATH", "")
        self._model: object | None = None

    def _load_model(self) -> object:
        """モデルを遅延ロードする（コールドスタート短縮のため初回のみ）。"""
        if self._model is None:
            if not self._model_path:
                raise RuntimeError("MODEL_PATH is not configured")
            # ultralytics は import が重いので必要になるまで読み込まない
            from ultralytics import YOLO

            self._model = YOLO(self._model_path)
        return self._model

    def detect(
        self,
        image: Image.Image,
        conf_threshold: float = DEFAULT_CONF_THRESHOLD,
    ) -> list[DetectedPanel]:
        """1ページ分の画像からコマを検出する。

        Args:
            image: ページ画像。
            conf_threshold: 信頼度の下限。

        Returns:
            検出されたコマのリスト。
        """
        model = self._load_model()
        results = model.predict(
            image,
            conf=conf_threshold,
            classes=[PANEL_CLASS_ID],  # text クラスを除外し、コマ枠のみ検出
            verbose=False,
        )
        boxes = results[0].boxes
        xyxy_boxes = [tuple(map(float, row)) for row in boxes.xyxy.tolist()]
        confs = [float(c) for c in boxes.conf.tolist()]
        return results_to_panels(
            xyxy_boxes,
            confs,
            width=image.width,
            height=image.height,
            conf_threshold=conf_threshold,
        )
