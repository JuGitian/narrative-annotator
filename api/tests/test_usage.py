"""トークン使用量の記録のテスト。

Vertex AI には無料枠が無いので、実績を残しておかないと費用を
あとから確認できない。
"""

import json
import logging
from types import SimpleNamespace

import pytest

from api.annotator.usage import log_usage
from api.annotator.usage import logger as usage_logger
from api.annotator.vertex import estimate_cost_usd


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

    def test_cached_tokens_are_charged_at_the_cached_price(self) -> None:
        """入力 1000 のうち 400 がキャッシュ済み（入力の内数）。"""
        usage = SimpleNamespace(
            prompt_token_count=1000, candidates_token_count=200,
            cached_content_token_count=400,
        )
        record = log_usage(
            "gemini-3.5-flash-lite", "annotate", SimpleNamespace(usage_metadata=usage)
        )
        assert record["input_tokens"] == 1000
        assert record["cached_tokens"] == 400
        # 0.30 * 600 + 0.03 * 400 + 2.50 * 200（USD/Mtok）
        assert record["cost_usd"] == round(0.00018 + 0.000012 + 0.0005, 6)

    @pytest.mark.parametrize("extra", [{}, {"cached_content_token_count": None}])
    def test_no_cached_tokens_means_zero(self, extra: dict) -> None:
        usage = SimpleNamespace(
            prompt_token_count=1000, candidates_token_count=200, **extra
        )
        record = log_usage(
            "gemini-3.5-flash-lite", "annotate", SimpleNamespace(usage_metadata=usage)
        )
        assert record["cached_tokens"] == 0
        assert record["cost_usd"] == round(0.0003 + 0.0005, 6)

    def test_thinking_tokens_are_charged_as_output(self) -> None:
        """思考トークン（thoughts_token_count）は出力の単価で課金される。

        candidates_token_count には含まれないので、足さないと安く見積もる。
        """
        usage = SimpleNamespace(
            prompt_token_count=1000, candidates_token_count=200,
            thoughts_token_count=300,
        )
        record = log_usage(
            "gemini-3.5-flash-lite", "annotate", SimpleNamespace(usage_metadata=usage)
        )
        assert record["output_tokens"] == 200
        assert record["thinking_tokens"] == 300
        # 0.30 * 1000 + 2.50 * (200 + 300)（USD/Mtok）
        assert record["cost_usd"] == round(0.0003 + 0.00125, 6)

    def test_no_thinking_tokens_means_zero(self) -> None:
        usage = SimpleNamespace(
            prompt_token_count=1000, candidates_token_count=200,
            thoughts_token_count=None,
        )
        record = log_usage(
            "gemini-3.5-flash-lite", "annotate", SimpleNamespace(usage_metadata=usage)
        )
        assert record["thinking_tokens"] == 0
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


class TestEstimateCost:
    def test_model_without_cached_price_is_not_discounted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """キャッシュ済み単価を確認していないモデルは、安く見積もらない。"""
        from api.annotator import vertex

        model = "unchecked-model"
        monkeypatch.setitem(
            vertex.KNOWN_MODELS, model, vertex.ModelInfo(model, 1.0, 2.0)
        )
        assert estimate_cost_usd(model, 1000, 200, 400) == estimate_cost_usd(
            model, 1000, 200
        )

    def test_cached_tokens_never_exceed_the_input(self) -> None:
        model = "gemini-3.5-flash-lite"
        assert estimate_cost_usd(model, 1000, 0, 5000) == estimate_cost_usd(
            model, 1000, 0, 1000
        )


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
