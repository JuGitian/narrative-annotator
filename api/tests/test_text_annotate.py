"""文字だけの分析（小説）のテスト。

モデルは呼ばない。プロンプトの組み立て・モデルの選択・POST /annotate-text の
形を、偽のアノテーターで確かめる。体系と本文は架空のもの。
"""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from api.annotator.models import model_for_purpose
from api.annotator.taxonomy import Taxonomy
from api.annotator.text_llm import build_text_request, chunk_paragraphs
from api.main import app, get_text_annotator

TEST_API_KEY = "test-api-key"
TAXONOMY = {
    "version": "fixture",
    "categories": [
        {"domain": "甲", "mid": "到来", "subs": ["初出", "再来"]},
        {"domain": "乙", "mid": "衝突", "subs": ["口論", "非難"]},
    ],
}
PARAGRAPHS = [
    {"paragraph_id": "ta", "number": 1, "text": "太郎は峠に着いた。", "kind": "地の文", "break_before": False},
    {"paragraph_id": "tb", "number": 2, "text": "「待とう。」", "kind": "会話", "break_before": False},
    {"paragraph_id": "tc", "number": 3, "text": "次郎が怒鳴った。", "kind": "地の文", "break_before": True},
]


class TestBuildTextRequest:
    def test_paragraphs_are_numbered_with_kind_and_break_marks(self) -> None:
        request = build_text_request(
            PARAGRAPHS, Taxonomy.from_dict(TAXONOMY), ["太郎"], "", 1
        )
        text = "\n".join(part for part in request.contents if isinstance(part, str))

        assert "[1]（地の文）太郎は峠に着いた。" in text
        assert "[2]（会話）「待とう。」" in text
        assert "── 区切りの候補 ──\n[3]" in text
        assert "到来" in text and "口論" in text
        assert "太郎" in text
        assert "シーン番号は 1 から" in text

    def test_schema_asks_for_viewpoint_flashback_and_speakers(self) -> None:
        request = build_text_request(PARAGRAPHS, Taxonomy.from_dict(TAXONOMY), [], "", 1)
        scene = request.schema["properties"]["scenes"]["items"]

        for name in ("viewpoint", "flashback", "paragraph_speakers"):
            assert name in scene["properties"], name
            assert name in scene["required"], name
        assert "段落" in scene["properties"]["panel_numbers"]["description"]

    def test_system_prompt_is_for_novels(self) -> None:
        request = build_text_request(PARAGRAPHS, Taxonomy.from_dict(TAXONOMY), [], "", 1)

        assert "小説" in request.system_prompt
        assert "コマ" not in request.system_prompt


class TestChunkParagraphs:
    def test_splits_at_paragraph_boundaries_under_the_limit(self) -> None:
        paragraphs = [{"text": "あ" * 40} for _ in range(5)]

        chunks = chunk_paragraphs(paragraphs, max_chars=100)

        assert [len(chunk) for chunk in chunks] == [2, 2, 1]

    def test_a_long_paragraph_is_its_own_chunk(self) -> None:
        paragraphs = [{"text": "あ" * 10}, {"text": "い" * 500}, {"text": "う" * 10}]

        assert [len(chunk) for chunk in chunk_paragraphs(paragraphs, max_chars=100)] == [1, 1, 1]

    def test_empty_gives_no_chunks(self) -> None:
        assert chunk_paragraphs([], max_chars=100) == []


class TestModelForPurpose:
    def test_purpose_variable_wins(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("ANNOTATOR_MODEL", "gemini-3.5-flash-lite")
        monkeypatch.setenv("ANNOTATOR_TEXT_MODEL", "gemini-3.8-flash")

        assert model_for_purpose("text") == "gemini-3.8-flash"
        assert model_for_purpose("vision") == "gemini-3.5-flash-lite"

    def test_falls_back_to_the_common_default(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.delenv("ANNOTATOR_TEXT_MODEL", raising=False)
        monkeypatch.delenv("ANNOTATOR_VISION_MODEL", raising=False)
        monkeypatch.setenv("ANNOTATOR_MODEL", "gemini-3.5-flash-lite")

        assert model_for_purpose("text") == "gemini-3.5-flash-lite"

    def test_override_must_be_a_known_model(self) -> None:
        assert model_for_purpose("text", "gemini-3.8-flash") == "gemini-3.8-flash"
        with pytest.raises(ValueError):
            model_for_purpose("text", "some-unknown-model")

    def test_unknown_purpose_raises(self) -> None:
        with pytest.raises(ValueError):
            model_for_purpose("audio")


class FakeTextAnnotator:
    """段落 1〜2 をシーン1、3 をシーン2 にする偽物。渡されたモデル名を覚える。"""

    def __init__(self) -> None:
        self.models: list[str | None] = []

    def annotate_paragraphs(
        self, paragraphs, taxonomy, characters, context, start_scene, emotions=None, model=None
    ):
        self.models.append(model)
        self.last_model = model or "fake-text/v1"
        return [
            {
                "scene": start_scene, "panel_numbers": [1, 2], "summary": "太郎が峠で待つ",
                "characters": ["太郎"], "panel_characters": [],
                "subject": "太郎", "mid_category": "到来", "sub_category": "初出",
                "object": "", "reason": "初登場", "confidence": 0.8,
                "viewpoint": "語り手", "flashback": False,
                "paragraph_speakers": [{"panel": 2, "speaker": "太郎"}],
            },
            {
                "scene": start_scene + 1, "panel_numbers": [3], "summary": "次郎が怒る",
                "characters": ["次郎"], "panel_characters": [],
                "subject": "次郎", "mid_category": "衝突", "sub_category": "口論",
                "object": "太郎", "reason": "怒鳴る", "confidence": 0.7,
                "viewpoint": "太郎", "flashback": True, "paragraph_speakers": [],
            },
        ]


@pytest.fixture()
def fake() -> FakeTextAnnotator:
    return FakeTextAnnotator()


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch, fake: FakeTextAnnotator) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    app.dependency_overrides[get_text_annotator] = lambda: fake
    yield TestClient(app)
    app.dependency_overrides.clear()


def _post(client: TestClient, **extra):
    payload = {"taxonomy": TAXONOMY, "paragraphs": PARAGRAPHS, "characters": ["太郎"],
               "start_scene": 5, **extra}
    return client.post("/annotate-text", json=payload, headers={"X-Api-Key": TEST_API_KEY})


class TestAnnotateTextEndpoint:
    def test_returns_one_row_per_paragraph(self, client: TestClient) -> None:
        body = _post(client).json()

        assert [row["paragraph_id"] for row in body["paragraphs"]] == ["ta", "tb", "tc"]
        assert [row["scene"] for row in body["paragraphs"]] == [5, 5, 6]
        assert body["next_scene"] == 7

    def test_scene_values_are_copied_and_speakers_are_per_paragraph(self, client: TestClient) -> None:
        rows = _post(client).json()["paragraphs"]

        assert rows[0]["mid_category"] == rows[1]["mid_category"] == "到来"
        assert [row["speaker"] for row in rows] == ["", "太郎", ""]
        assert [row["viewpoint"] for row in rows] == ["語り手", "語り手", "太郎"]
        assert [row["flashback"] for row in rows] == [False, False, True]

    def test_new_names_and_context_are_returned(self, client: TestClient) -> None:
        body = _post(client).json()

        assert body["characters"] == ["次郎"]
        assert "S6: 次郎が怒る" in body["context"]

    def test_new_names_come_from_scene_characters_not_objects(
        self, client: TestClient, fake: FakeTextAnnotator, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """小説では目的語に場所や出来事が入る（走れメロスで「村」「妹の結婚式」）。

        名簿には、シーンの登場人物と主語だけを足す。目的語からは足さない。
        """
        original = fake.annotate_paragraphs

        def with_place(*args, **kwargs):
            scenes = original(*args, **kwargs)
            scenes[0]["object"] = "村"
            scenes[1]["characters"] = ["次郎", "三郎"]
            return scenes

        monkeypatch.setattr(fake, "annotate_paragraphs", with_place)
        body = _post(client).json()

        assert body["characters"] == ["次郎", "三郎"]

    def test_model_override_is_passed_and_reported(self, client: TestClient, fake: FakeTextAnnotator) -> None:
        body = _post(client, model="gemini-3.8-flash").json()

        assert fake.models == ["gemini-3.8-flash"]
        assert body["model"] == "gemini-3.8-flash"

    def test_unknown_model_override_is_400(self, client: TestClient, fake: FakeTextAnnotator) -> None:
        response = _post(client, model="some-unknown-model")

        assert response.status_code == 400
        assert fake.models == []

    def test_requires_the_api_key(self, client: TestClient) -> None:
        response = client.post("/annotate-text", json={"taxonomy": TAXONOMY, "paragraphs": PARAGRAPHS})

        assert response.status_code == 401


class TestCategoryGuidance:
    """カテゴリの選び方の指示（2026-12-25 の質の測定で見つかった誤りへの対策）。

    セロ弾きのゴーシュ・おじいさんのランプの 17 シーンのうち 5 つで、来訪・移動などの
    入口の出来事にカテゴリが付き、場面の中心の出来事が落ちていた。
    """

    def test_選ぶのは場面の中心の出来事で入口の登場や移動ではない(self) -> None:
        from api.annotator.text_llm import TEXT_SYSTEM_PROMPT

        assert "【カテゴリの選び方】" in TEXT_SYSTEM_PROMPT
        assert "中心の出来事" in TEXT_SYSTEM_PROMPT
        assert "入口" in TEXT_SYSTEM_PROMPT

    def test_主語と目的語も中心の出来事に合わせる(self) -> None:
        from api.annotator.text_llm import TEXT_SYSTEM_PROMPT

        assert "subject / object も" in TEXT_SYSTEM_PROMPT

    def test_一段落だけのシーンを作らない(self) -> None:
        from api.annotator.text_llm import TEXT_SYSTEM_PROMPT

        assert "1つの段落だけのシーン" in TEXT_SYSTEM_PROMPT

    def test_物語の外枠は導入や結末を表す分類を考える(self) -> None:
        from api.annotator.text_llm import TEXT_SYSTEM_PROMPT

        assert "物語の外枠" in TEXT_SYSTEM_PROMPT
        assert "導入や結末を表す分類" in TEXT_SYSTEM_PROMPT

    def test_指示の文に分類の名前を書かない(self) -> None:
        """分類の名前は送る体系（研究室の定義）から選ばせる。指示に名前を書くと、公開のコードに定義が載る。"""
        from api.annotator.text_llm import TEXT_SYSTEM_PROMPT

        assert "外的" not in TEXT_SYSTEM_PROMPT
        assert "「出現」" not in TEXT_SYSTEM_PROMPT


class TestBrokenTaxonomy:
    """_categories が空・小カテゴリが重複していると、500 ではなく原因つきの 400 を返す。"""

    def test_empty_categories_is_400_with_reason(self, client: TestClient, fake: FakeTextAnnotator) -> None:
        response = _post(client, taxonomy={"version": "x", "categories": []})

        assert response.status_code == 400
        assert "_categories" in response.json()["detail"]

    def test_duplicate_sub_is_400_with_reason(self, client: TestClient) -> None:
        taxonomy = {"version": "x", "categories": [
            {"domain": "甲", "mid": "到来", "subs": ["初出"]},
            {"domain": "乙", "mid": "衝突", "subs": ["初出"]},
        ]}
        response = _post(client, taxonomy=taxonomy)

        assert response.status_code == 400
        assert "初出" in response.json()["detail"]
