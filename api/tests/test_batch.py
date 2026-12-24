"""Batch 用の JSONL の行を作る・読むテスト。

ジョブの投入も Cloud Storage への書き込みもしない。出力の行は、公式の例
（status / response / request の写し）と同じ形の偽物を使う。
"""

import base64
import json

import pytest
from PIL import Image

from api.annotator.batch import build_batch_line, parse_batch_output, request_key
from api.annotator.taxonomy import Taxonomy
from api.annotator.vlm import SYSTEM_PROMPT, SceneRequest, build_scene_request

TAXONOMY = Taxonomy.from_dict({
    "version": "t",
    "categories": [{"domain": "領域甲", "mid": "中甲", "subs": ["小甲一"]}],
})


def _request(koma: int = 1, cache_friendly: bool = False) -> SceneRequest:
    page = {
        "page": 1,
        "image": Image.new("RGB", (60, 80), "white"),
        "panels": [{"koma": koma, "bbox": [0.1, 0.1, 0.5, 0.5]}],
    }
    return build_scene_request(
        [page], TAXONOMY, ["人物A"], "", 1, cache_friendly=cache_friendly
    )


def _output(line: str, **changes) -> str:
    """入力の行に対する、成功した出力の行を作る。"""
    text = json.dumps({"scenes": [{"scene": 1, "subject": "人物Aさん", "object": ""}]})
    row = {
        "status": "",
        "processed_time": "2026-01-01T00:00:00+00:00",
        "request": json.loads(line)["request"],
        "response": {
            "candidates": [
                {"content": {"parts": [{"text": text}]}, "finishReason": "STOP"}
            ],
            "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5},
        },
    }
    return json.dumps(row | changes, ensure_ascii=False)


def _answer(parts: list, reason: str = "STOP") -> dict:
    return {"candidates": [{"content": {"parts": parts}, "finishReason": reason}]}


class TestBuildBatchLine:
    @pytest.mark.parametrize("cache_friendly", [False, True])
    def test_sends_the_same_contents_as_the_sync_call(self, cache_friendly) -> None:
        request = _request(cache_friendly=cache_friendly)
        line = build_batch_line(request)
        assert "\n" not in line
        body = json.loads(line)["request"]
        (content,) = body["contents"]
        assert content["role"] == "user"
        restored = tuple(
            part["text"] if "text" in part
            else base64.b64decode(part["inlineData"]["data"], validate=True)
            for part in content["parts"]
        )
        assert restored == request.contents
        assert body["systemInstruction"] == {"parts": [{"text": SYSTEM_PROMPT}]}
        assert body["generationConfig"]["temperature"] == 0.2
        assert body["generationConfig"]["responseMimeType"] == "application/json"

    def test_schema_is_in_the_rest_form(self) -> None:
        """同期の呼び出しで SDK がする変換（型の大文字・項目の順）と同じ形。"""
        schema = {
            "type": "object",
            "properties": {
                # 「type」という名前の項目を、型の指定と取り違えない
                "type": {"type": "string", "enum": ["object"]},
                "list": {
                    "type": "array",
                    "items": {"type": "object", "properties": {"a": {"type": "integer"}}},
                },
            },
            "required": ["type"],
        }
        line = build_batch_line(SceneRequest(contents=("文",), schema=schema))
        assert json.loads(line)["request"]["generationConfig"]["responseSchema"] == {
            "type": "OBJECT",
            "properties": {
                "type": {"type": "STRING", "enum": ["object"]},
                "list": {
                    "type": "ARRAY",
                    # 項目が1つだけなら、SDK と同じく順を付けない
                    "items": {"type": "OBJECT", "properties": {"a": {"type": "INTEGER"}}},
                },
            },
            "propertyOrdering": ["type", "list"],
            "required": ["type"],
        }

    def test_images_can_be_cloud_storage_uris(self) -> None:
        line = build_batch_line(_request(), image_uris=["gs://example/1.png"])
        part = json.loads(line)["request"]["contents"][0]["parts"][0]
        assert part == {
            "fileData": {"fileUri": "gs://example/1.png", "mimeType": "image/png"}
        }

    def test_number_of_uris_must_match_the_images(self) -> None:
        with pytest.raises(ValueError, match="画像"):
            build_batch_line(_request(), image_uris=[])


class TestParseBatchOutput:
    def test_returns_the_same_scenes_as_the_sync_call(self) -> None:
        line = build_batch_line(_request())
        (result,) = parse_batch_output([_output(line)], ["人物A"])
        assert result.error is None
        assert result.scenes == [{"scene": 1, "subject": "人物A", "object": ""}]
        assert result.usage == {"promptTokenCount": 10, "candidatesTokenCount": 5}

    def test_results_are_matched_by_the_echoed_request(self) -> None:
        """出力の順は保証されないので、写された request で対応づける。"""
        lines = [build_batch_line(_request(koma)) for koma in (1, 2)]
        results = parse_batch_output([_output(line) for line in reversed(lines)], [])
        assert [r.key for r in results] == [request_key(x) for x in reversed(lines)]
        assert results[0].key != results[1].key

    def test_failed_row_does_not_stop_the_others(self) -> None:
        line = build_batch_line(_request())
        failed = _output(line, status='Bad Request: {"error": {"code": 400}}', response={})
        results = parse_batch_output([failed, "", _output(line)], [])
        assert len(results) == 2
        assert results[0].scenes is None
        assert "Bad Request" in results[0].error
        assert results[0].key == request_key(line)
        assert results[1].error is None

    @pytest.mark.parametrize(
        ("response", "expected"),
        [
            ({}, "回答がありません"),
            ({"promptFeedback": {"blockReason": "SAFETY"}}, "SAFETY"),
            (_answer([{"text": '{"scenes": ['}], "MAX_TOKENS"), "MAX_TOKENS"),
            (_answer([{"text": "{}"}]), "scenes"),
            (_answer([{"text": "[]"}]), "シーン"),
            (_answer([{"text": '{"scenes": [1]}'}]), "シーン"),
        ],
    )
    def test_unusable_answer_is_an_error(self, response, expected) -> None:
        line = build_batch_line(_request())
        (result,) = parse_batch_output([_output(line, response=response)], [])
        assert result.scenes is None
        assert expected in result.error

    @pytest.mark.parametrize("row", ['{"status": ', "[]", "{}"])
    def test_broken_row_has_no_key(self, row) -> None:
        (result,) = parse_batch_output([row], [])
        assert result.key is None
        assert result.scenes is None
        assert result.error

    def test_answer_split_into_parts_and_thoughts(self) -> None:
        line = build_batch_line(_request())
        parts = [{"text": "考え", "thought": True}, {"text": '{"scenes"'}, {"text": ": []}"}]
        (result,) = parse_batch_output([_output(line, response=_answer(parts))], [])
        assert result.error is None
        assert result.scenes == []
