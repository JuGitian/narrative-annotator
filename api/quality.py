"""ページ被覆率の算出。

被覆率 = Σコマ面積 / ページ面積。コマ検出漏れを検知する唯一の指標
（検出されなかったコマには conf 値も行も存在しないため）。
pages シートの coverage 列に入り、閾値未満はビューワーで警告表示する。
"""

from collections.abc import Sequence

# bbox は正規化 0〜1 の (x, y, w, h)
Bbox = tuple[float, float, float, float]

_EPSILON = 1e-9


def page_coverage(bboxes: Sequence[Bbox]) -> float:
    """ページ被覆率を算出する。

    コマ同士の重なりは考慮せず面積の単純和をとる（仕様）。
    和が 1.0 を超える場合は 1.0 に丸める。

    Args:
        bboxes: 正規化 0〜1 の (x, y, w, h) の列。

    Returns:
        0.0〜1.0 の被覆率。

    Raises:
        ValueError: bbox が正規化範囲を外れている場合。
    """
    total = 0.0
    for bbox in bboxes:
        _validate_bbox(bbox)
        _, _, w, h = bbox
        total += w * h
    return min(total, 1.0)


def _validate_bbox(bbox: Bbox) -> None:
    """bbox が正規化 0〜1 の範囲に収まっていることを検証する。

    Args:
        bbox: 検証対象の (x, y, w, h)。

    Raises:
        ValueError: 座標・サイズが範囲外の場合。
    """
    x, y, w, h = bbox
    if w <= 0 or h <= 0:
        raise ValueError(f"bbox width/height must be positive: {bbox}")
    if x < 0 or y < 0 or x + w > 1 + _EPSILON or y + h > 1 + _EPSILON:
        raise ValueError(f"bbox must be within normalized range 0-1: {bbox}")
