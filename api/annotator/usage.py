"""LLM のトークン使用量の記録。

Vertex AI には無料枠が無いため、費用は実際に使ったトークン数で決まる。
呼び出しごとに使用量と概算費用をログへ残し、あとから
`gcloud logging read` で実績を確認できるようにする。
"""

import json
import logging
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar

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

# 集計の対象になる数の項目（log_usage の記録と同じ名前）
_TOKEN_KEYS = ("input_tokens", "cached_tokens", "output_tokens", "thinking_tokens")


class UsageCollector:
    """collect_usage の間に記録された使用量を集める。"""

    def __init__(self) -> None:
        self.records: list[dict] = []
        # 応答に使用量が無かった呼び出しの数（費用はかかったが、額が分からない）
        self.missing = 0

    def total(self) -> dict | None:
        """使用量の合計。1件も無ければ None（使用量が分からない）。

        使用量の無い呼び出しが混ざっていれば、calls（全体の回数）と missing_calls を足す。
        呼び出し側（GAS の費用の記録）は、その割合だけ見込みで補う。
        """
        if not self.records:
            return None
        total: dict = {key: sum(record[key] for record in self.records) for key in _TOKEN_KEYS}
        total["cost_usd"] = round(sum(record["cost_usd"] for record in self.records), 6)
        if self.missing:
            total["calls"] = len(self.records) + self.missing
            total["missing_calls"] = self.missing
        return total


_collector: ContextVar[UsageCollector | None] = ContextVar("usage_collector", default=None)


@contextmanager
def collect_usage() -> Iterator[UsageCollector]:
    """この中で log_usage が記録した使用量を集める。

    アノテーターは複数の要求で共有されるので、アノテーターには持たせない
    （ContextVar は要求ごとに分かれる）。
    """
    collector = UsageCollector()
    token = _collector.set(collector)
    try:
        yield collector
    finally:
        _collector.reset(token)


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
        collector = _collector.get()
        if collector is not None:
            collector.missing += 1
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
    collector = _collector.get()
    if collector is not None:
        collector.records.append(record)
    return record
