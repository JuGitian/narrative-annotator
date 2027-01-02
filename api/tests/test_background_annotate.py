"""背景史の AI 下書き（POST /annotate-background）のテスト。

モデルは呼ばない。送る内容の組み立て・出力の型・答えの検証（語彙外は値に入れず印にする）・
エンドポイントの形を、偽のアノテーターで確かめる。語・人物・文章はすべて架空のもの。
"""

import json
from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from api.annotator.background_llm import (
    BACKGROUND_ELEMENT_KEYS,
    build_background_request,
    parse_background,
)
from api.main import app, get_background_annotator

TEST_API_KEY = "test-api-key"

VOCAB = {
    "elements": {
        "content": {
            "majors": ["甲の出来事", "乙の出来事"],
            "minors": {"甲の出来事": ["甲の一", "甲の二"], "乙の出来事": ["乙の一"]},
            "notes": {"甲の出来事": {"description": "甲の説明", "typical": "", "boundary": ""}},
            "minorNotes": {},
        },
        "method": {"majors": ["丙の手法"], "minors": {"丙の手法": ["丙の一"]}, "notes": {}, "minorNotes": {}},
        "function": {"majors": ["丁の働き"], "minors": {"丁の働き": []}, "notes": {}, "minorNotes": {}},
        "acceptance": {"majors": ["戊の受け止め"], "minors": {"戊の受け止め": ["戊の一"]}, "notes": {}, "minorNotes": {}},
    }
}
SCENES = [
    {"no": 1, "volume": "1巻", "title": "第1話", "subject": "太郎", "mid": "導入", "sub": "日常", "object": "", "summary": "", "target": False},
    {"no": 2, "volume": "1巻", "title": "第1話", "subject": "太郎", "mid": "展開", "sub": "再会", "object": "次郎", "summary": "太郎が峠で次郎と会う", "target": True},
    {"no": 3, "volume": "1巻", "title": "第2話", "subject": "次郎", "mid": "展開", "sub": "口論", "object": "太郎", "summary": "", "target": True},
]
STORIES = [{"character": "太郎", "scene": "1", "text": "太郎は幼いころ村を出た。"}]
CHAINS = [{"id": "c1", "subject": "太郎", "name": "村を出た過去"}]


def _request(**extra):
    args = {"work": "架空の作品", "vocab": VOCAB, "scenes": SCENES, "stories": STORIES, "chains": CHAINS, "examples": []}
    args.update(extra)
    return build_background_request(**args)


def _text(request) -> str:
    return "\n".join(part for part in request.contents if isinstance(part, str))


class TestBuildBackgroundRequest:
    def test_vocabulary_scenes_stories_and_chains_are_sent(self) -> None:
        text = _text(_request())

        assert "甲の出来事" in text and "甲の一" in text and "甲の説明" in text
        assert "村を出た過去" in text and "c1" in text
        assert "太郎は幼いころ村を出た。" in text
        assert "太郎が峠で次郎と会う" in text
        # 当てるシーンと、前後の手がかりのシーンを見分けられる
        assert "[S2]" in text and "[S3]" in text
        assert "当てる" in text

    def test_schema_limits_majors_and_minors_to_the_vocabulary_of_each_element(self) -> None:
        schema = _request().schema
        link = schema["properties"]["scenes"]["items"]["properties"]["links"]["items"]
        for key in BACKGROUND_ELEMENT_KEYS:
            assert key in link["required"]
        # 大と小は 1 組の選択肢で答えさせる（組が食い違わないように）。小のある大は、大だけでは選べない
        content = link["properties"]["content"]["properties"]
        assert content["pairs"]["items"]["enum"] == ["甲の出来事 > 甲の一", "甲の出来事 > 甲の二", "乙の出来事 > 乙の一"]
        # 小の無い大は、大だけを選択肢にする
        function = link["properties"]["function"]["properties"]
        assert function["pairs"]["items"]["enum"] == ["丁の働き"]
        scene = schema["properties"]["scenes"]["items"]
        assert "none" in scene["required"]

    def test_too_many_choices_fall_back_to_plain_strings(self) -> None:
        many = {"majors": ["多"], "minors": {"多": [f"語{i}" for i in range(300)]}, "notes": {}, "minorNotes": {}}
        vocab = {"elements": dict(VOCAB["elements"], method=many)}
        link = _request(vocab=vocab).schema["properties"]["scenes"]["items"]["properties"]["links"]["items"]
        assert "enum" not in link["properties"]["method"]["properties"]["pairs"]["items"]

    def test_examples_are_shown_as_worked_answers(self) -> None:
        example = {"scene": {"no": 9, "volume": "2巻", "title": "第5話", "subject": "三郎", "mid": "結末", "sub": "別れ", "object": "", "summary": ""},
                   "none": False, "links": [{"chain": "三郎 ／ 旅の理由", "content": {"majors": ["乙の出来事"], "minors": ["乙の一"]}}]}
        text = _text(_request(examples=[example]))
        assert "見本" in text and "旅の理由" in text and "乙の一" in text

    def test_system_prompt_allows_none_and_forbids_guessing(self) -> None:
        prompt = _request().system_prompt
        assert "背景史" in prompt
        assert "none" in prompt


def _answer(scenes) -> str:
    return json.dumps({"scenes": scenes}, ensure_ascii=False)


def _link(**extra):
    link = {"chain_id": "c1", "new_chain_subject": "", "new_chain_name": "",
            "content": {"majors": ["甲の出来事"], "minors": ["甲の一"]},
            "method": {"majors": [], "minors": []}, "function": {"majors": [], "minors": []},
            "acceptance": {"majors": [], "minors": []}, "reason": "理由", "confidence": 0.7}
    link.update(extra)
    return link


class TestParseBackground:
    def test_in_vocabulary_answer_is_kept(self) -> None:
        scenes = parse_background(_answer([{"no": 2, "none": False, "links": [_link()]}]), VOCAB, ["c1"], [2, 3])
        assert scenes[0]["no"] == 2
        assert scenes[0]["links"][0]["content"] == {"majors": ["甲の出来事"], "minors": ["甲の一"]}
        assert scenes[0]["links"][0]["review"] == []

    def test_out_of_vocabulary_words_are_not_put_in_the_values_but_marked(self) -> None:
        link = _link(content={"majors": ["甲の出来事", "丙の手法", "作った語"], "minors": ["乙の一", "知らない小"]})
        out = parse_background(_answer([{"no": 2, "none": False, "links": [link]}]), VOCAB, ["c1"], [2])[0]["links"][0]
        assert out["content"] == {"majors": ["甲の出来事"], "minors": []}
        assert out["review"] == [
            {"element": "content", "word": "丙の手法", "kind": "other_element"},
            {"element": "content", "word": "作った語", "kind": "unknown_major"},
            {"element": "content", "word": "乙の一", "kind": "missing_parent"},
            {"element": "content", "word": "知らない小", "kind": "unknown_minor"},
            {"element": "content", "word": "甲の出来事", "kind": "minor_undecided"},
        ]

    def test_pairs_keep_matching_minors_and_mark_a_minor_under_another_major(self) -> None:
        link = _link(content={"pairs": ["甲の出来事 > 甲の一", "乙の出来事 > 甲の二", "丁の働き > 丁の一"]},
                     function={"pairs": ["丁の働き"]})
        out = parse_background(_answer([{"no": 2, "none": False, "links": [link]}]), VOCAB, ["c1"], [2])[0]["links"][0]
        assert out["content"] == {"majors": ["甲の出来事", "乙の出来事"], "minors": ["甲の一"]}
        assert out["function"] == {"majors": ["丁の働き"], "minors": []}, "小の無い大は、小が無くても未決にしない"
        assert out["review"] == [
            {"element": "content", "word": "甲の二", "kind": "wrong_parent", "expected": "甲の出来事"},
            {"element": "content", "word": "丁の働き", "kind": "other_element"},
            {"element": "content", "word": "乙の出来事", "kind": "minor_undecided"},
        ]

    def test_none_scene_drops_links_and_unknown_scene_numbers_are_dropped(self) -> None:
        scenes = parse_background(_answer([
            {"no": 2, "none": True, "links": [_link()]},
            {"no": 99, "none": False, "links": [_link()]},
        ]), VOCAB, ["c1"], [2, 3])
        assert scenes == [{"no": 2, "none": True, "links": []}, {"no": 3, "none": None, "links": []}]

    def test_unknown_chain_becomes_a_new_chain_candidate_or_is_dropped(self) -> None:
        scenes = parse_background(_answer([{"no": 2, "none": False, "links": [
            _link(chain_id="c9", new_chain_subject="次郎", new_chain_name="兄との確執"),
            _link(chain_id="c9"),
        ]}]), VOCAB, ["c1"], [2])
        links = scenes[0]["links"]
        assert [(l["chain_id"], l["new_chain_subject"], l["new_chain_name"]) for l in links] == [("", "次郎", "兄との確執")]

    def test_scene_with_no_valid_links_and_not_none_has_no_links(self) -> None:
        empty = _link(content={"majors": [], "minors": []})
        scenes = parse_background(_answer([{"no": 2, "none": False, "links": [empty]}]), VOCAB, ["c1"], [2])
        assert scenes[0]["links"] == []

    def test_confidence_is_clamped(self) -> None:
        scenes = parse_background(_answer([{"no": 2, "none": False, "links": [_link(confidence=3)]}]), VOCAB, ["c1"], [2])
        assert scenes[0]["links"][0]["confidence"] == 1.0


class FakeBackgroundAnnotator:
    model_id = "gemini-3.5-flash-lite"

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def annotate_background(self, **kwargs):
        self.calls.append(kwargs)
        return [{"no": 2, "none": False, "links": [dict(_link(), review=[])]}, {"no": 3, "none": True, "links": []}]


@pytest.fixture()
def fake() -> FakeBackgroundAnnotator:
    return FakeBackgroundAnnotator()


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch, fake: FakeBackgroundAnnotator) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    app.dependency_overrides[get_background_annotator] = lambda: fake
    yield TestClient(app)
    app.dependency_overrides.clear()


def _post(client: TestClient, **extra):
    body = {"work": "架空の作品", "vocab": VOCAB, "scenes": SCENES, "stories": STORIES, "chains": CHAINS}
    body.update(extra)
    return client.post("/annotate-background", json=body, headers={"X-Api-Key": TEST_API_KEY})


class TestAnnotateBackgroundEndpoint:
    def test_returns_drafts_per_target_scene(self, client: TestClient, fake: FakeBackgroundAnnotator) -> None:
        response = _post(client)
        assert response.status_code == 200, response.text
        body = response.json()
        assert [scene["no"] for scene in body["scenes"]] == [2, 3]
        assert body["scenes"][1]["none"] is True
        assert body["model"] == "gemini-3.5-flash-lite"
        assert fake.calls[0]["work"] == "架空の作品"

    def test_model_override_is_passed_and_unknown_model_is_rejected(self, client: TestClient, fake: FakeBackgroundAnnotator) -> None:
        assert _post(client, model="gemini-3.8-flash").json()["model"] == "gemini-3.8-flash"
        assert fake.calls[-1]["model"] == "gemini-3.8-flash"
        assert _post(client, model="知らないモデル").status_code == 400

    def test_requires_api_key_and_a_target_scene(self, client: TestClient) -> None:
        assert client.post("/annotate-background", json={}).status_code == 401
        no_target = [dict(scene, target=False) for scene in SCENES]
        assert _post(client, scenes=no_target).status_code == 400


class _FailingModels:
    """送られた設定を覚えて、毎回失敗する偽のクライアント（呼び直しの回数を数える）。"""

    def __init__(self) -> None:
        self.calls: list[dict] = []

    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        raise RuntimeError("一時的な失敗")


class TestBackgroundOutputLimit:
    """費用の見込みを実費の上限にするため、出力の量に上限をかけ、呼び直さない（独立レビューの指摘）。"""

    def test_request_carries_the_output_limit(self) -> None:
        assert _request(max_output_tokens=600).max_output_tokens == 600
        assert _request().max_output_tokens is None

    def test_output_limit_is_sent_and_a_failure_is_not_retried(self) -> None:
        from types import SimpleNamespace

        from api.annotator.background_llm import BackgroundAnnotator

        annotator = BackgroundAnnotator("gemini-3.5-flash-lite")
        models = _FailingModels()
        annotator._client = SimpleNamespace(models=models)
        with pytest.raises(RuntimeError):
            annotator.annotate_background("架空の作品", VOCAB, SCENES, STORIES, CHAINS, [], max_output_tokens=600)
        assert len(models.calls) == 1, "呼び直すと、見込みの外の費用がかかる"
        assert models.calls[0]["config"].max_output_tokens == 600

    def test_endpoint_passes_the_output_limit(self, client: TestClient, fake: FakeBackgroundAnnotator) -> None:
        assert _post(client, max_output_tokens=900).status_code == 200
        assert fake.calls[-1]["max_output_tokens"] == 900
        assert _post(client, max_output_tokens=0).status_code == 422


class TestBackgroundInputLimit:
    """入力が GAS の見込み（max_input_tokens）を超えるなら、呼ばずに断る（独立レビュー 3 回目の指摘）。"""

    def test_input_over_the_limit_is_refused_before_generation(self) -> None:
        from types import SimpleNamespace

        from api.annotator.background_llm import BackgroundAnnotator, BackgroundInputTooLarge

        annotator = BackgroundAnnotator("gemini-3.5-flash-lite")
        models = _FailingModels()
        annotator._client = SimpleNamespace(models=models)
        with pytest.raises(BackgroundInputTooLarge):
            annotator.annotate_background("架空の作品", VOCAB, SCENES, STORIES, CHAINS, [], max_input_tokens=10)
        assert models.calls == [], "断るときは呼ばない"

    def test_input_within_the_limit_is_sent(self) -> None:
        from types import SimpleNamespace

        from api.annotator.background_llm import BackgroundAnnotator

        annotator = BackgroundAnnotator("gemini-3.5-flash-lite")
        models = _FailingModels()
        annotator._client = SimpleNamespace(models=models)
        with pytest.raises(RuntimeError):
            annotator.annotate_background("架空の作品", VOCAB, SCENES, STORIES, CHAINS, [], max_input_tokens=10**6)
        assert len(models.calls) == 1

    def test_endpoint_returns_400_and_passes_the_limit(self, client: TestClient, fake: FakeBackgroundAnnotator) -> None:
        assert _post(client, max_input_tokens=5000).status_code == 200
        assert fake.calls[-1]["max_input_tokens"] == 5000
        assert _post(client, max_input_tokens=0).status_code == 422
