"""小説・漫画の分析の費用（応答に載せる使用量と、GAS の単価の表）のテスト。モデルは呼ばない。"""

import io
import json
import re
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient

from api.annotator.text_llm import TextSceneAnnotator
from api.annotator.usage import collect_usage, log_usage
from api.annotator.vertex import KNOWN_MODELS
from api.annotator.vlm import VlmSceneAnnotator
from api.main import app, get_annotator, get_drive_downloader, get_text_annotator

GAS_COST_FILE = Path(__file__).parents[2] / "gas" / "NovelCostLogic.gs"


def _response(input_tokens: int, output_tokens: int, thinking: int = 0, text: str = "") -> SimpleNamespace:
    usage = SimpleNamespace(
        prompt_token_count=input_tokens, candidates_token_count=output_tokens,
        cached_content_token_count=None, thoughts_token_count=thinking,
    )
    return SimpleNamespace(usage_metadata=usage, text=text)


class TestCollectUsage:
    def test_sums_the_calls_inside_the_block(self) -> None:
        log_usage("gemini-3.5-flash-lite", "x", _response(999, 999))
        with collect_usage() as usage:
            log_usage("gemini-3.5-flash-lite", "x", _response(1_000_000, 0))
            log_usage("gemini-3.5-flash-lite", "x", _response(0, 600_000, thinking=400_000))

        assert usage.total() == {
            "input_tokens": 1_000_000, "cached_tokens": 0, "output_tokens": 600_000,
            "thinking_tokens": 400_000, "cost_usd": 2.8,
        }

    def test_counts_the_calls_without_usage(self) -> None:
        """使用量の無い応答があれば、その数と全体の回数を返す（呼び出し側が見込みで補う）。"""
        with collect_usage() as usage:
            log_usage("gemini-3.5-flash-lite", "x", _response(1_000_000, 0))
            log_usage("gemini-3.5-flash-lite", "x", SimpleNamespace(usage_metadata=None, text=""))

        total = usage.total()
        assert total is not None
        assert total["cost_usd"] == 0.3
        assert total["calls"] == 2
        assert total["missing_calls"] == 1

    def test_is_none_when_no_call_had_usage(self) -> None:
        """1 件も使用量が無ければ None のまま（呼び出し側は全部を見込みで数える）。"""
        with collect_usage() as usage:
            log_usage("gemini-3.5-flash-lite", "x", SimpleNamespace(usage_metadata=None, text=""))

        assert usage.total() is None

    def test_is_none_when_nothing_was_recorded(self) -> None:
        with collect_usage() as usage:
            pass

        assert usage.total() is None


SCENES = {"scenes": [{
    "scene": 1, "panel_numbers": [1], "summary": "太郎が来る", "characters": ["太郎"],
    "panel_characters": [], "subject": "太郎", "mid_category": "到来", "sub_category": "初出",
    "object": "", "reason": "", "confidence": 0.9, "viewpoint": "語り手", "flashback": False,
    "paragraph_speakers": [],
}]}


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    """本物の TextSceneAnnotator に、偽物の Vertex AI のクライアントを入れる。"""
    monkeypatch.setenv("API_KEY", "k")
    annotator = TextSceneAnnotator("gemini-3.5-flash-lite")
    annotator._client = SimpleNamespace(models=SimpleNamespace(
        generate_content=lambda **_: _response(5000, 1000, text=json.dumps(SCENES))
    ))
    app.dependency_overrides[get_text_annotator] = lambda: annotator
    yield TestClient(app)
    app.dependency_overrides.clear()


def test_annotate_text_returns_the_usage_of_the_call(client: TestClient) -> None:
    body = client.post("/annotate-text", headers={"X-Api-Key": "k"}, json={
        "taxonomy": {"version": "t", "categories": [{"domain": "甲", "mid": "到来", "subs": ["初出"]}]},
        "paragraphs": [{"paragraph_id": "ta", "number": 1, "text": "太郎が来た。"}],
    }).json()

    assert body["usage"]["input_tokens"] == 5000
    assert body["usage"]["cost_usd"] == pytest.approx(5000 * 0.30 / 1e6 + 1000 * 2.50 / 1e6)


def _one_page_pdf(_file_id: str) -> bytes:
    pdf = pdfium.PdfDocument.new()
    pdf.new_page(595, 842)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


@pytest.mark.parametrize("has_usage", [True, False])
def test_annotate_returns_the_usage_of_the_call(
    monkeypatch: pytest.MonkeyPatch, has_usage: bool
) -> None:
    """漫画の /annotate も、/annotate-text と同じ形の使用量を返す。取れなければ None。"""
    monkeypatch.setenv("API_KEY", "k")
    response = _response(6000, 600, thinking=400, text=json.dumps(SCENES))
    if not has_usage:
        response.usage_metadata = None
    annotator = VlmSceneAnnotator("gemini-3.5-flash-lite")
    annotator._client = SimpleNamespace(
        models=SimpleNamespace(generate_content=lambda **_: response)
    )
    monkeypatch.setitem(app.dependency_overrides, get_annotator, lambda: annotator)
    monkeypatch.setitem(app.dependency_overrides, get_drive_downloader, lambda: _one_page_pdf)

    body = TestClient(app).post("/annotate", headers={"X-Api-Key": "k"}, json={
        "drive_file_id": "dummy",
        "taxonomy": {"version": "t", "categories": [{"domain": "甲", "mid": "到来", "subs": ["初出"]}]},
        "pages": [{"page": 1, "panels": [{"panel_id": "a", "koma": 1, "bbox": [0, 0, 1, 1]}]}],
    }).json()

    assert body["panels"][0]["subject"] == "太郎"
    if not has_usage:
        assert body["usage"] is None
        return
    assert body["usage"] == {
        "input_tokens": 6000, "cached_tokens": 0, "output_tokens": 600, "thinking_tokens": 400,
        "cost_usd": pytest.approx((6000 * 0.30 + 1000 * 2.50) / 1e6),
    }


def test_gas_prices_match_the_api_prices() -> None:
    """GAS の見込みの単価が、API の単価の表（vertex.py）と同じこと。片方だけ直すのを防ぐ。"""
    source = GAS_COST_FILE.read_text(encoding="utf-8")
    table = json.loads(re.search(r"var NOVEL_MODEL_PRICES = (\{.*?\n\});", source, re.S).group(1))

    expected = {
        model_id: {
            "input": info.input_usd_per_mtok, "output": info.output_usd_per_mtok,
            "changes": [
                {"from": change.effective_from.isoformat(),
                 "input": change.input_usd_per_mtok, "output": change.output_usd_per_mtok}
                for change in info.changes
            ],
        }
        for model_id, info in KNOWN_MODELS.items()
    }
    assert table == expected
