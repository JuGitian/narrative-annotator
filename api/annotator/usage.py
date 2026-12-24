"""LLM のトークン使用量の記録。

Vertex AI には無料枠が無いため、費用は実際に使ったトークン数で決まる。
呼び出しごとに使用量と概算費用をログへ残し、あとから
`gcloud logging read` で実績を確認できるようにする。
"""

import json
import logging
import sys

from api.annotator.vertex import estimate_cost_usd

logger = logging.getLogger("api.usage")


def _configure_logger() -> None:
    """使用量ログを確実に標準出力へ出す。

    ルートロガーの既定は WARNING で、レベルもハンドラも持たない
    ロガーの INFO は捨てられる。uvicorn も自分のロガーしか設定
    しないため、ここで自前のハンドラを持たせる。
    """
    if logger.handlers:
        return
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    # ルートへ流すと書式が二重に付くので、ここで止める
    logger.propagate = False


_configure_logger()


def log_usage(model_id: str, endpoint: str, response: object) -> dict:
    """レスポンスからトークン使用量を取り出してログに残す。

    Args:
        model_id: 使ったモデル。
        endpoint: 呼び出し元の識別子（"annotate" など）。
        response: google.genai のレスポンス。

    Returns:
        記録した内容。使用量が取れなければ空の辞書。
    """
    usage = getattr(response, "usage_metadata", None)
    if usage is None:
        return {}

    input_tokens = int(getattr(usage, "prompt_token_count", 0) or 0)
    output_tokens = int(getattr(usage, "candidates_token_count", 0) or 0)
    # キャッシュから読まれた分。prompt_token_count の内数で、無ければ None が入る
    cached_tokens = int(getattr(usage, "cached_content_token_count", 0) or 0)
    # 思考の分。candidates_token_count に含まれないが、出力の単価で課金される
    thinking_tokens = int(getattr(usage, "thoughts_token_count", 0) or 0)
    record = {
        "event": "llm_usage",
        "endpoint": endpoint,
        "model": model_id,
        "input_tokens": input_tokens,
        "cached_tokens": cached_tokens,
        "output_tokens": output_tokens,
        "thinking_tokens": thinking_tokens,
        "cost_usd": round(
            estimate_cost_usd(
                model_id, input_tokens, output_tokens + thinking_tokens, cached_tokens
            ),
            6,
        ),
    }
    logger.info(json.dumps(record, ensure_ascii=False))
    return record
