"""単価の表（api/annotator/vertex.py）のテスト。

値は 2026-12-24 に Vertex AI の公式の料金ページとモデルのバージョンのページで
確かめたもの（Standard・Global のエンドポイント）。
"""

from datetime import date

import pytest

from api.annotator.models import model_for_purpose
from api.annotator.vertex import KNOWN_MODELS, estimate_cost_usd, model_info


class TestScheduledPrice:
    def test_38_flash_keeps_the_introductory_price_until_the_end_of_2026(self) -> None:
        info = model_info("gemini-3.8-flash", on=date(2026, 12, 31))

        assert (info.input_usd_per_mtok, info.output_usd_per_mtok) == (0.75, 3.75)
        assert info.cached_input_usd_per_mtok == 0.075

    def test_38_flash_doubles_from_2027(self) -> None:
        info = model_info("gemini-3.8-flash", on=date(2027, 1, 1))

        assert (info.input_usd_per_mtok, info.output_usd_per_mtok) == (1.50, 7.50)
        assert info.cached_input_usd_per_mtok == 0.15

    def test_estimate_uses_the_price_of_the_given_day(self) -> None:
        before = estimate_cost_usd("gemini-3.8-flash", 1_000_000, 0, on=date(2026, 12, 31))
        after = estimate_cost_usd("gemini-3.8-flash", 1_000_000, 0, on=date(2027, 1, 2))

        assert (before, after) == (0.75, 1.50)

    def test_models_without_a_change_are_the_same_on_any_day(self) -> None:
        assert model_info("gemini-3.5-flash-lite", on=date(2027, 6, 1)).input_usd_per_mtok == 0.30


class TestRetiredModels:
    @pytest.mark.parametrize("model", ["gemini-2.5-flash", "gemini-2.5-pro"])
    def test_retired_models_are_not_listed(self, model: str) -> None:
        """2026-10-20 に Vertex AI での提供が終わったので、選べないようにする。"""
        assert model not in KNOWN_MODELS
        with pytest.raises(ValueError):
            model_for_purpose("text", model)


class TestEveryEntry:
    def test_has_a_checked_day_and_a_source(self) -> None:
        for model_id, info in KNOWN_MODELS.items():
            assert info.checked_on, model_id
            assert info.source.startswith("https://cloud.google.com/"), model_id

    def test_has_a_cached_price(self) -> None:
        """どのモデルもキャッシュ済み入力の単価を確かめた（無ければ割り引かない）。"""
        for model_id, info in KNOWN_MODELS.items():
            assert info.cached_input_usd_per_mtok is not None, model_id


class TestCandidateModel:
    """比べる候補（docs/model-prices-1226.md）。既定にはしない。"""

    def test_31_flash_lite_can_be_chosen_per_work(self) -> None:
        assert model_for_purpose("text", "gemini-3.1-flash-lite") == "gemini-3.1-flash-lite"
        assert model_for_purpose("vision", "gemini-3.1-flash-lite") == "gemini-3.1-flash-lite"

    def test_31_flash_lite_prices_checked_on_1226(self) -> None:
        info = KNOWN_MODELS["gemini-3.1-flash-lite"]
        assert (info.input_usd_per_mtok, info.output_usd_per_mtok) == (0.25, 1.50)
        assert info.cached_input_usd_per_mtok == 0.025
        assert info.checked_on == "2026-12-26"

    def test_the_default_stays_35_flash_lite(self) -> None:
        from api.annotator.models import FALLBACK_MODEL

        assert FALLBACK_MODEL == "gemini-3.5-flash-lite"
