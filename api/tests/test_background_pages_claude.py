"""PoC を Claude の API で呼ぶ部分の純粋関数の試験（JUL-667）。モデルは呼ばない。"""

import base64
import json
from pathlib import Path

import pytest

from api.annotator.background_pages_claude import (
    ClaudeLedger,
    build_claude_content,
    claude_cost_usd,
    claude_image_tokens,
    read_api_key,
    strict_schema,
)


def test_cost_uses_the_price_per_million_tokens_and_the_long_prompt_price_of_haiku() -> None:
    assert claude_cost_usd("claude-opus-5-6", 100_000, 10_000) == pytest.approx(0.4 + 0.2)
    assert claude_cost_usd("claude-haiku-5-5", 90_000, 10_000) == pytest.approx(0.009 + 0.005)
    assert claude_cost_usd("claude-haiku-5-5", 120_000, 10_000) == pytest.approx(0.06 + 0.025), \
        "入力が 10 万トークンを超えると、入力も出力も高い値段になる"
    with pytest.raises(ValueError):
        claude_cost_usd("知らないモデル", 1, 1)


def test_image_tokens_are_28_pixel_tiles_and_capped() -> None:
    assert claude_image_tokens(990, 1400) == 36 * 50
    assert claude_image_tokens(4000, 6000) <= 4784, "大きな画像は縮められるので、上限を超えない"


def test_strict_schema_closes_every_object() -> None:
    schema = {"type": "object", "properties": {
        "a": {"type": "array", "items": {"type": "object", "properties": {"b": {"type": "string"}}, "required": ["b"]}}},
        "required": ["a"]}
    strict = strict_schema(schema)
    assert strict["additionalProperties"] is False
    assert strict["properties"]["a"]["items"]["additionalProperties"] is False
    assert "additionalProperties" not in schema, "元の型は変えない"


def test_content_puts_the_prompt_first_and_labels_each_page_image() -> None:
    content = build_claude_content("指示", [(4, b"jpg4"), (5, b"jpg5")])
    assert content[0] == {"type": "text", "text": "指示"}
    assert content[1] == {"type": "text", "text": "── 4 ページ"}
    assert content[2]["type"] == "image"
    assert content[2]["source"] == {"type": "base64", "media_type": "image/jpeg",
                                    "data": base64.standard_b64encode(b"jpg4").decode()}
    assert content[3]["text"] == "── 5 ページ" and len(content) == 5


def test_read_api_key_strips_and_rejects_an_empty_file(tmp_path: Path) -> None:
    key = tmp_path / "k"
    key.write_text("  abc\n", encoding="utf-8")
    assert read_api_key(key) == "abc"
    key.write_text("\n", encoding="utf-8")
    with pytest.raises(ValueError) as error:
        read_api_key(key)
    assert "abc" not in str(error.value)


def test_ledger_adds_spending_and_refuses_beyond_the_limit(tmp_path: Path) -> None:
    ledger = ClaudeLedger(tmp_path / "ledger.json", limit_usd=1.0)
    assert ledger.spent_usd() == 0.0
    ledger.add({"model": "claude-haiku-5-5", "usd": 0.4, "what": "第 1 話"})
    ledger.add({"model": "claude-opus-5-6", "usd": 0.5, "what": "第 1 話"})
    assert ledger.spent_usd() == pytest.approx(0.9)
    assert ledger.allows(0.1) and not ledger.allows(0.11)
    assert len(json.loads((tmp_path / "ledger.json").read_text(encoding="utf-8"))["entries"]) == 2


def test_schema_instruction_and_json_extraction_without_enforced_format() -> None:
    from api.annotator.background_pages_claude import extract_json, schema_instruction
    text = schema_instruction({"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]})
    assert "JSON" in text and '"a"' in text
    assert extract_json('```json\n{"a": "x"}\n```') == {"a": "x"}, "コードの囲みを外す"
    assert extract_json('前置き {"a": "y"} 後書き') == {"a": "y"}
    assert extract_json("JSON ではない") is None
