"""VLM に送る内容のテスト。

暗黙のキャッシュが効く並びは切り替えで使う。既定（off）で送る内容が
変わると、精度の比較ができなくなる。一字一句をここで固定する。
体系・人物は架空のもの。API は呼ばない（偽のクライアントだけ）。
"""

import json
from types import SimpleNamespace

import pytest
from PIL import Image

from api.annotator.emotion import EmotionTaxonomy
from api.annotator.taxonomy import Taxonomy
from api.annotator.vlm import SYSTEM_PROMPT, VlmSceneAnnotator, _build_schema

CACHE_ENV = "ANNOTATOR_CACHE_FRIENDLY"

TAXONOMY = Taxonomy.from_dict({
    "version": "t",
    "categories": [
        {"domain": "領域甲", "mid": "中甲", "subs": ["小甲一", "小甲二"]},
        {"domain": "領域乙", "mid": "中乙", "subs": ["小乙一"]},
    ],
})
EMOTIONS = EmotionTaxonomy.from_dict(
    {"emotions": [{"representative": "感情甲", "synonyms": ["類義甲"]}]}
)

FIXED_TEXT = (
    "【カテゴリ体系】\n"
    "[領域甲] 中甲: 小甲一 / 小甲二\n"
    "[領域乙] 中乙: 小乙一\n\n"
    "【感情の語彙】\n感情甲（類義甲）\n\n"
)
IDENTIFIERS_TEXT = (
    "【名前が読み取れない人物に使う識別子の例】\n"
    + ", ".join(
        f"{kind}{number}"
        for kind in ("男性", "女性", "医師", "看護師", "患者", "子ども")
        for number in range(1, 5)
    )
    + ", 不明\n\n"
)
ROSTER_TEXT = (
    "【既に登場が確認できている人物】\n人物A, 人物B\n"
    "※同じ人物ならこの表記をそのまま使ってください\n\n"
)
CHANGING_TEXT = (
    "【直前までの流れ】\nS1: 前の場面\n\n"
    "【今回の画像】2枚（読む順に並んでいます）\n"
    "含まれるコマ番号: 5, 6\n"
    "シーン番号は 2 から続けてください。"
)


def _pages(first_koma: int = 5) -> list[dict]:
    return [
        {
            "page": number,
            "image": Image.new("RGB", (60, 80), "white"),
            "panels": [{"koma": koma, "bbox": [0.1, 0.1, 0.5, 0.5]}],
        }
        for number, koma in ((1, first_koma), (2, first_koma + 1))
    ]


class FakeModels:
    """送られた内容を覚えて、決まったシーンを返す偽のクライアント。"""

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        scene = {"scene": 2, "subject": "人物Aさん", "object": ""}
        return SimpleNamespace(text=json.dumps({"scenes": [scene]}))


def _send(pages=None, characters=("人物A", "人物B"), context="S1: 前の場面",
          emotions=EMOTIONS) -> tuple[dict, list[dict]]:
    """偽のクライアントで1回呼び、送った内容と戻り値を返す。"""
    annotator = VlmSceneAnnotator("gemini-3.5-flash-lite")
    models = FakeModels()
    annotator._client = SimpleNamespace(models=models)
    scenes = annotator.annotate_pages(
        pages or _pages(), TAXONOMY, list(characters), context, 2, emotions
    )
    return models.calls[0], scenes


def _kinds(contents: list) -> list[str]:
    return ["text" if isinstance(part, str) else "image" for part in contents]


@pytest.fixture(autouse=True)
def _default_order(monkeypatch) -> None:
    monkeypatch.delenv(CACHE_ENV, raising=False)


class TestDefaultRequest:
    def test_text_is_unchanged(self) -> None:
        call, _ = _send()
        assert _kinds(call["contents"]) == ["image", "image", "text"]
        assert call["contents"][-1] == (
            FIXED_TEXT + ROSTER_TEXT + IDENTIFIERS_TEXT + CHANGING_TEXT
        )

    def test_text_without_roster_context_and_emotions(self) -> None:
        call, _ = _send(characters=(), context="", emotions=None)
        text = call["contents"][-1]
        assert "【感情の語彙】" not in text
        assert "\n（まだいません。あなたが読み取ってください）\n" in text
        assert "【直前までの流れ】\n（ここが話の冒頭です）\n\n" in text

    def test_config_and_images_are_unchanged(self) -> None:
        call, _ = _send()
        config = call["config"]
        assert call["model"] == "gemini-3.5-flash-lite"
        assert config.system_instruction == SYSTEM_PROMPT
        assert config.response_mime_type == "application/json"
        assert config.response_schema == _build_schema(TAXONOMY, EMOTIONS)
        assert config.temperature == 0.2
        for part in call["contents"][:2]:
            assert part.inline_data.mime_type == "image/png"
            assert part.inline_data.data.startswith(b"\x89PNG")

    def test_subject_is_normalized_to_the_roster(self) -> None:
        _, scenes = _send()
        assert scenes[0]["subject"] == "人物A"


class TestCacheFriendlyRequest:
    @pytest.fixture(autouse=True)
    def _enable(self, _default_order, monkeypatch) -> None:
        monkeypatch.setenv(CACHE_ENV, "1")

    def test_fixed_text_comes_first(self) -> None:
        call, _ = _send()
        assert _kinds(call["contents"]) == ["text", "image", "image", "text"]
        assert call["contents"][0] == FIXED_TEXT + IDENTIFIERS_TEXT
        assert call["contents"][-1] == ROSTER_TEXT + CHANGING_TEXT

    def test_prefix_is_the_same_across_calls(self) -> None:
        """画像・名簿・流れが違っても、先頭は変わらない（キャッシュの条件）。"""
        first, _ = _send()
        second, _ = _send(
            pages=_pages(first_koma=9), characters=("人物C",), context="S9: 別の場面"
        )
        assert first["contents"][0] == second["contents"][0]
        assert first["contents"][-1] != second["contents"][-1]
        assert first["config"] == second["config"]

    def test_only_the_order_changes(self, monkeypatch) -> None:
        """並べ替えるだけで、文を足したり落としたりしない。"""
        on, _ = _send()
        monkeypatch.delenv(CACHE_ENV)
        off, _ = _send()
        on_text = on["contents"][0] + on["contents"][-1]
        assert sorted(on_text) == sorted(off["contents"][-1])
        assert on["contents"][1:3] == off["contents"][:2]
        assert on["config"] == off["config"]


@pytest.mark.parametrize("value", ["", "0", "false", "off"])
def test_off_values_keep_the_default_order(monkeypatch, value) -> None:
    monkeypatch.setenv(CACHE_ENV, value)
    call, _ = _send()
    assert _kinds(call["contents"]) == ["image", "image", "text"]


def test_model_for_this_call_is_sent_to_vertex() -> None:
    """作品ごとのモデルは、その呼び出しだけに使う（器の既定は変えない）。"""
    annotator = VlmSceneAnnotator("gemini-3.5-flash-lite")
    models = FakeModels()
    annotator._client = SimpleNamespace(models=models)

    annotator.annotate_pages(_pages(), TAXONOMY, ["人物A"], "", 1, EMOTIONS, model="gemini-3.8-flash")
    annotator.annotate_pages(_pages(), TAXONOMY, ["人物A"], "", 1, EMOTIONS)

    assert [call["model"] for call in models.calls] == ["gemini-3.8-flash", "gemini-3.5-flash-lite"]
