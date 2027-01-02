"""ページの画像から背景史を付ける PoC を、Claude の API（無料クレジット）で呼ぶための部品（JUL-667）。

全体 PMO の指示（2027-01-02）で、Vertex AI の代わりに Claude の無料クレジットを使う。
- キーはファイルから読み、クライアントに直接渡す。表示・ログ・環境変数に出さない
- この件の合計の上限（10 ドル）を、使った額の記録（ClaudeLedger）で守る
- 料金は公式の料金表（https://platform.claude.com/docs/en/about-claude/pricing 2027-01-02 に確認）
- 画像のトークン数は、28 ピクセル四方の区画の数（Claude 4.7 以降は 1 枚あたり最大 4784）
"""

from __future__ import annotations

import base64
import copy
import json
import math
from pathlib import Path
from typing import Sequence

# 100 万トークンあたりのドル（入力, 出力）。Haiku 5.5 は、入力が 10 万トークンを超えると高い値段になる
CLAUDE_PRICES_USD: dict[str, tuple[float, float]] = {
    "claude-opus-5-6": (4.0, 20.0),
    "claude-haiku-5-5": (0.10, 0.50),
}
HAIKU_LONG_PROMPT_TOKENS = 100_000
HAIKU_LONG_PROMPT_PRICES_USD = (0.50, 2.50)

# 画像の区画の大きさと、1 枚の上限（Claude 4.7 以降の高解像度の扱い）
IMAGE_TILE_PIXELS = 28
IMAGE_MAX_LONG_EDGE = 2576
IMAGE_MAX_TOKENS = 4784


def claude_cost_usd(model: str, input_tokens: int, output_tokens: int) -> float:
    """入力と出力（考えた分を含む）のトークン数から、ドルの額を出す。

    Raises:
        ValueError: 料金の分からないモデルのとき。
    """
    if model not in CLAUDE_PRICES_USD:
        raise ValueError(f"料金の分からないモデルです: {model}")
    prices = CLAUDE_PRICES_USD[model]
    if model == "claude-haiku-5-5" and input_tokens > HAIKU_LONG_PROMPT_TOKENS:
        prices = HAIKU_LONG_PROMPT_PRICES_USD
    return (input_tokens * prices[0] + output_tokens * prices[1]) / 1_000_000


def claude_image_tokens(width: int, height: int) -> int:
    """1 枚の画像のトークン数。上限を超える画像は、縦横の比を保って縮められる前提で数える。"""
    def tokens(w: float, h: float) -> int:
        return math.ceil(w / IMAGE_TILE_PIXELS) * math.ceil(h / IMAGE_TILE_PIXELS)

    scale = min(1.0, IMAGE_MAX_LONG_EDGE / max(width, height))
    while tokens(width * scale, height * scale) > IMAGE_MAX_TOKENS:
        scale *= 0.99
    return tokens(width * scale, height * scale)


def strict_schema(schema: dict) -> dict:
    """構造化出力の型にする。すべての object に additionalProperties: false を付ける（元の型は変えない）。"""
    result = copy.deepcopy(schema)

    def close(node: object) -> None:
        if isinstance(node, dict):
            if node.get("type") == "object":
                node["additionalProperties"] = False
            for value in node.values():
                close(value)
        elif isinstance(node, list):
            for value in node:
                close(value)

    close(result)
    return result


def build_claude_content(prompt: str, pages: Sequence[tuple[int, bytes]]) -> list[dict]:
    """送る中身。指示の文のあとに、ページごとに「── N ページ」と JPEG の画像を続ける。"""
    content: list[dict] = [{"type": "text", "text": prompt}]
    for page, jpeg in pages:
        content.append({"type": "text", "text": f"── {page} ページ"})
        content.append({"type": "image", "source": {
            "type": "base64", "media_type": "image/jpeg", "data": base64.standard_b64encode(jpeg).decode()}})
    return content


def read_api_key(path: Path) -> str:
    """キーをファイルから読む。値は戻り値にだけ入れ、例外の文にも出さない。

    Raises:
        ValueError: ファイルが空のとき。
    """
    key = path.read_text(encoding="utf-8").strip()
    if not key:
        raise ValueError(f"キーのファイルが空です: {path.name}")
    return key


class ClaudeLedger:
    """この件で使った額の記録（リポジトリの外の JSON）。上限を超える呼び出しを断るために使う。"""

    def __init__(self, path: Path, limit_usd: float) -> None:
        """記録のファイルと、この件の合計の上限（ドル）。"""
        self.path = path
        self.limit_usd = limit_usd

    def _entries(self) -> list[dict]:
        if not self.path.exists():
            return []
        return list(json.loads(self.path.read_text(encoding="utf-8")).get("entries", []))

    def spent_usd(self) -> float:
        """これまでに使った額の合計。"""
        return sum(float(entry["usd"]) for entry in self._entries())

    def allows(self, estimate_usd: float) -> bool:
        """見込みを足しても上限の内なら True。"""
        return self.spent_usd() + estimate_usd <= self.limit_usd + 1e-9

    def add(self, entry: dict) -> None:
        """1 回の呼び出しの実績（model・usd・トークン数など）を足す。"""
        entries = self._entries() + [entry]
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps({"limit_usd": self.limit_usd, "entries": entries}, ensure_ascii=False),
                             encoding="utf-8")


def schema_instruction(schema: dict) -> str:
    """出力の型を API に強制させないときに、指示の文の末尾に付ける答えの形。

    Claude Opus 5.6 は、ページの多い呼び出しで構造化出力が schema_enforcement_failed になった（JUL-667）。
    型は文で示し、答えの語彙は parse_pages_response の検査で確かめる。
    """
    return ("\n\n【答えの形】次の JSON Schema に合う JSON だけを返してください。説明の文やコードの囲みは付けないでください:\n"
            + json.dumps(strict_schema(schema), ensure_ascii=False))


def extract_json(text: str) -> dict | None:
    """答えの文から JSON の object を取り出す。コードの囲みや前後の文は外す。読めなければ None。"""
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        value = json.loads(text[start:end + 1])
    except json.JSONDecodeError:
        return None
    return value if isinstance(value, dict) else None
