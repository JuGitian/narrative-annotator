"""bbox 座標変換ユーティリティ。

YOLO の出力（ピクセル xyxy）と、シート・API 契約で使う正規化 xywh の
変換を一箇所に閉じ込める（CLAUDE.md: 座標変換には必ず単体テスト）。
ピクセル値をシートや API に載せてはならない。
"""

# ピクセル座標 (x1, y1, x2, y2)
Xyxy = tuple[float, float, float, float]
# 正規化 0〜1 の (x, y, w, h)
NormalizedBbox = tuple[float, float, float, float]

_ROUND_DIGITS = 4


def xyxy_to_normalized(xyxy: Xyxy, width: int, height: int) -> NormalizedBbox:
    """ピクセル xyxy を正規化 (x, y, w, h) に変換する。

    画像外にはみ出た座標は画像内に切り詰め、4桁に丸める。

    Args:
        xyxy: 左上原点のピクセル座標 (x1, y1, x2, y2)。
        width: 元画像の幅 px。
        height: 元画像の高さ px。

    Returns:
        正規化 0〜1 の (x, y, w, h)。

    Raises:
        ValueError: 画像サイズが0以下、または x1 >= x2 / y1 >= y2 の場合。
    """
    if width <= 0 or height <= 0:
        raise ValueError(f"image size must be positive: {width}x{height}")

    x1, y1, x2, y2 = xyxy
    if x1 >= x2 or y1 >= y2:
        raise ValueError(f"degenerate box (x1 >= x2 or y1 >= y2): {xyxy}")

    x1 = min(max(x1, 0.0), width)
    x2 = min(max(x2, 0.0), width)
    y1 = min(max(y1, 0.0), height)
    y2 = min(max(y2, 0.0), height)

    return (
        round(x1 / width, _ROUND_DIGITS),
        round(y1 / height, _ROUND_DIGITS),
        round((x2 - x1) / width, _ROUND_DIGITS),
        round((y2 - y1) / height, _ROUND_DIGITS),
    )
