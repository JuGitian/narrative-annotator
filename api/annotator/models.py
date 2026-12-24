"""用途ごとのモデルの選択（docs/NOVEL_DESIGN.md §4）。

- vision: 画像を見る（漫画の分析・小説の文字起こし）。環境変数 ANNOTATOR_VISION_MODEL
- text: 文字だけの分析（小説）。環境変数 ANNOTATOR_TEXT_MODEL

どちらも未設定なら、これまでの ANNOTATOR_MODEL（既定 gemini-3.5-flash-lite）を使う。
作品ごとの指定（要求の model）は、単価を確かめたモデル（vertex.KNOWN_MODELS）に限る。
知らないモデルを通すと、費用の見積もりも記録もできないため。
"""

import os

from api.annotator.vertex import KNOWN_MODELS

FALLBACK_MODEL = "gemini-3.5-flash-lite"
PURPOSE_ENV_VARS = {
    "vision": "ANNOTATOR_VISION_MODEL",
    "text": "ANNOTATOR_TEXT_MODEL",
}


def model_for_purpose(purpose: str, override: str | None = None) -> str:
    """用途と作品ごとの指定から、使うモデルを決める。

    Args:
        purpose: "vision" か "text"。
        override: 作品ごとの指定。空なら環境変数で決める。

    Returns:
        モデルの ID。

    Raises:
        ValueError: 用途が違う、または指定が単価を確かめたモデルでない場合。
    """
    if purpose not in PURPOSE_ENV_VARS:
        raise ValueError(f"用途は {', '.join(PURPOSE_ENV_VARS)} のどれかです: {purpose!r}")
    chosen = (override or "").strip()
    if chosen:
        if chosen not in KNOWN_MODELS:
            raise ValueError(
                f"単価を確かめていないモデルは選べません: {chosen!r}。"
                f"選べるモデル: {', '.join(sorted(KNOWN_MODELS))}"
            )
        return chosen
    return (
        os.environ.get(PURPOSE_ENV_VARS[purpose], "").strip()
        or os.environ.get("ANNOTATOR_MODEL", "").strip()
        or FALLBACK_MODEL
    )
