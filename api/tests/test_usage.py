"""トークン使用量の記録のテスト。

Vertex AI には無料枠が無いので、実績を残しておかないと費用を
あとから確認できない。
"""

import json
import logging

from api.annotator.usage import log_usage
from api.annotator.usage import logger as usage_logger


class FakeUsage:
    prompt_token_count = 1000
    candidates_token_count = 200


class FakeResponse:
    usage_metadata = FakeUsage()


class TestLogUsage:
    def test_records_tokens_and_cost(self) -> None:
        record = log_usage("gemini-3.5-flash-lite", "annotate", FakeResponse())
        assert record["input_tokens"] == 1000
        assert record["output_tokens"] == 200
        # 0.30 USD/Mtok * 1000 + 2.50 USD/Mtok * 200
        assert record["cost_usd"] == round(0.0003 + 0.0005, 6)

    def test_returns_empty_when_usage_is_missing(self) -> None:
        """使用量が取れなくても呼び出し自体は壊さない。"""
        assert log_usage("gemini-3.5-flash-lite", "annotate", object()) == {}

    def test_writes_one_json_line(self, caplog) -> None:
        """あとから集計できるよう、1行の JSON で残す。"""
        with caplog.at_level(logging.INFO, logger="api.usage"):
            log_usage("gemini-3.5-flash-lite", "structure", FakeResponse())
        payload = json.loads(caplog.records[-1].message)
        assert payload["event"] == "llm_usage"
        assert payload["endpoint"] == "structure"


class TestLoggerIsActuallyEmitting:
    """caplog 無しでも実際に出力されることを確かめる。

    ルートロガーの既定レベルは WARNING なので、レベルもハンドラも
    持たないロガーの INFO は捨てられる。caplog は検査用にレベルと
    ハンドラを付けてしまい、この取りこぼしを隠す。
    """

    def test_info_level_is_enabled(self) -> None:
        """既定のままだと INFO はルートの WARNING に阻まれて消える。"""
        assert usage_logger.isEnabledFor(logging.INFO)

    def test_has_its_own_handler(self) -> None:
        """ルートにハンドラが無い環境でも自力で出せること。"""
        assert usage_logger.handlers
