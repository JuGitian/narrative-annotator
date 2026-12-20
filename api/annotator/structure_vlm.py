"""VLM によるページ種別・話タイトルの読み取り（Phase 2 タスク①）。

電書バト版 PDF はテキストレイヤが無く（全ページ0文字）、アウトラインも
画像ファイル名だけなので、話タイトルの取得には画像認識が必須
（docs/PHASE2_DESIGN.md §1.2）。
"""

import io
import json
import time
from collections.abc import Sequence

from api.annotator.usage import log_usage
from api.annotator.vertex import DEFAULT_MODEL, create_client

# 一時的な失敗だけを短く再試行する。長く待つと呼び出し側（GAS）の
# 待ち時間上限を超え、サーバーは成功しているのに GAS が諦めて
# 二重に処理してしまう
MAX_ATTEMPTS = 2
RETRY_WAIT_SECONDS = 3

PAGE_TYPES = ["表紙", "目次", "扉", "本編", "奥付", "広告", "その他"]

SYSTEM_PROMPT = """\
あなたは漫画単行本の構成を読み取る担当者です。渡されたページ画像を見て、
各ページの種別と、そのページに書かれた話タイトルを報告してください。

【ページ種別】
- 表紙: 単行本の表紙・裏表紙
- 目次: 収録話の一覧が載っているページ
- 扉: 各話の始まりを示すページ。話タイトルが大きく書かれている
- 本編: 物語のコマが並ぶ通常のページ
- 奥付: 著者名・発行者・発行日などの書誌情報
- 広告: 他作品の宣伝
- その他: 白紙など上記に当てはまらないもの

【話タイトル】
- 扉ページに書かれた話タイトルを、見たままの文字で書き写してください
  （例:「第1話 研修医の夜」）
- 扉ページ以外では空文字にしてください
- 目次ページの場合は、そこに並ぶ話タイトルを toc_titles に列挙してください

【重要】
- 判断に迷う場合は confidence を下げてください。後で人間が確認します
- 話タイトルを推測で補わないでください。読めた文字だけを書いてください
"""

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "pages": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "page": {"type": "integer"},
                    "page_type": {"type": "string", "enum": PAGE_TYPES},
                    "chapter_title": {"type": "string"},
                    "toc_titles": {"type": "array", "items": {"type": "string"}},
                    "confidence": {"type": "number"},
                },
                "required": ["page", "page_type", "chapter_title", "confidence"],
            },
        }
    },
    "required": ["pages"],
}


class VlmStructureReader:
    """Vertex AI の VLM でページ種別と話タイトルを読む。"""

    def __init__(self, model_id: str | None = None) -> None:
        """読み取り器を作る。

        Args:
            model_id: 使うモデル。省略時は環境変数 ANNOTATOR_MODEL の値。
        """
        self._model_id = model_id or DEFAULT_MODEL
        self._client = None

    @property
    def model_id(self) -> str:
        """読み取りに使ったモデルの識別子。"""
        return self._model_id

    def read_pages(self, pages: Sequence[dict]) -> list[dict]:
        """ページ群の種別と話タイトルを読む。

        Args:
            pages: `{"page": int, "image": PIL 画像}` の列。

        Returns:
            ページごとの読み取り結果。
        """
        from google.genai import types

        if self._client is None:
            self._client = create_client()

        parts = []
        for page in pages:
            buffer = io.BytesIO()
            page["image"].convert("RGB").save(buffer, format="PNG")
            parts.append(
                types.Part.from_bytes(data=buffer.getvalue(), mime_type="image/png")
            )

        numbers = [page["page"] for page in pages]
        instruction = (
            "画像は次のページ番号の順に並んでいます: "
            + ", ".join(f"p{n}" for n in numbers)
            + "\n各ページについて報告してください。"
        )

        last_error: Exception | None = None
        for attempt in range(MAX_ATTEMPTS):
            try:
                response = self._client.models.generate_content(
                    model=self._model_id,
                    contents=[*parts, instruction],
                    config=types.GenerateContentConfig(
                        system_instruction=SYSTEM_PROMPT,
                        response_mime_type="application/json",
                        response_schema=RESPONSE_SCHEMA,
                        temperature=0.0,
                    ),
                )
                log_usage(self._model_id, "structure", response)
                return json.loads(response.text)["pages"]
            except Exception as error:  # noqa: BLE001
                last_error = error
                # レート制限はここで粘らず呼び出し側のバックオフに任せる
                if _is_rate_limited(error) or attempt >= MAX_ATTEMPTS - 1:
                    break
                time.sleep(RETRY_WAIT_SECONDS)
        raise last_error  # type: ignore[misc]


def _is_rate_limited(error: Exception) -> bool:
    """レート制限（429）による失敗か判定する。

    Args:
        error: 発生した例外。

    Returns:
        レート制限なら True。
    """
    text = str(error)
    return "429" in text or "RESOURCE_EXHAUSTED" in text
