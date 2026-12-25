"""小説の分析の費用（応答に載せる使用量と、GAS の単価の表）のテスト。モデルは呼ばない。"""

import json
import re
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from api.annotator.text_llm import TextSceneAnnotator
from api.annotator.usage import collect_usage, log_usage
from api.annotator.vertex import KNOWN_MODELS
from api.main import app, get_text_annotator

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
