"""Vertex AI の Batch 推論（料金は半額）の下ごしらえ。

入力の JSONL の行を作る関数と、出力の行を同期の呼び出しと同じシーンの形に
戻す関数だけを持つ。ジョブの投入と Cloud Storage への書き込みはしない。
今の API・GAS からは呼ばれない。

行の形は 2026-12-24 に公式ページで確認した:
https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/batch-prediction-from-cloud-storage

実際に動かす前に確かめること（公式ページに記載が無かった）:
- 画像を行に埋め込めるか（inlineData）。例は Cloud Storage の URI（fileData）だけ
- 構造化出力（responseSchema）が Batch でも効くか
- 出力の行の順が入力と同じか、行に識別子を付けられるか。頼らずに済むよう、
  出力に写される request の本文で対応づける（request_key）

同期の呼び出しは、前の回答から「直前までの流れ」・名簿・シーン番号を次へ渡す。
Batch は全部を一度に投げるため、これらを渡せない。シーン番号は受け取った後で
振り直す必要があり、精度への影響は測っていない。
"""

import base64
import hashlib
import json
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field

from api.annotator.vlm import SceneRequest, parse_scenes


@dataclass(frozen=True)
class BatchResult:
    """Batch の出力1行の結果。

    Attributes:
        key: どの入力の行への回答か（request_key の値）。読めなければ None。
        scenes: シーンの列。失敗した行は None。
        error: 失敗の理由。成功なら None。
        usage: 使用量（usageMetadata のまま）。
    """

    key: str | None
    scenes: list[dict] | None
    error: str | None = None
    usage: dict = field(default_factory=dict)


def build_batch_line(
    request: SceneRequest, image_uris: Sequence[str] | None = None
) -> str:
    """送る内容から、入力の JSONL の1行を作る。

    Args:
        request: build_scene_request が組み立てた内容。
        image_uris: 画像を置いた Cloud Storage の URI（画像と同じ順）。
            省略時は画像を行に埋め込む。

    Returns:
        改行を含まない JSON。

    Raises:
        ValueError: URI の数が画像の数と合わない場合。
    """
    images = [part for part in request.contents if isinstance(part, bytes)]
    if image_uris is not None and len(image_uris) != len(images):
        raise ValueError(
            f"画像 {len(images)} 枚に対して URI が {len(image_uris)} 件です"
        )
    uris = iter(image_uris) if image_uris is not None else None

    parts: list[dict] = []
    for part in request.contents:
        if isinstance(part, str):
            parts.append({"text": part})
        elif uris is not None:
            parts.append({"fileData": {"fileUri": next(uris), "mimeType": "image/png"}})
        else:
            data = base64.b64encode(part).decode("ascii")
            parts.append({"inlineData": {"data": data, "mimeType": "image/png"}})

    body = {
        "contents": [{"role": "user", "parts": parts}],
        "systemInstruction": {"parts": [{"text": request.system_prompt}]},
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseSchema": _rest_schema(request.schema),
            "temperature": request.temperature,
        },
    }
    return json.dumps({"request": body}, ensure_ascii=False)


def request_key(line: str) -> str:
    """入力の行の本文から、回答と対応づけるための値を作る。

    Args:
        line: build_batch_line が作った行。

    Returns:
        本文（文と画像）のハッシュ値。
    """
    return _key_of(json.loads(line)["request"])


def parse_batch_output(
    lines: Iterable[str], characters: Sequence[str]
) -> list[BatchResult]:
    """出力の JSONL を、1行ずつシーンの列に戻す。

    失敗した行があっても止めず、理由を error に入れて返す。

    Args:
        lines: 出力の行。空行は飛ばす。
        characters: 登場人物の名簿（表記をそろえるために使う）。

    Returns:
        行ごとの結果（出力の行の順）。
    """
    return [_parse_row(line, characters) for line in lines if line.strip()]


def _parse_row(line: str, characters: Sequence[str]) -> BatchResult:
    """出力の1行を結果にする。"""
    try:
        row = json.loads(line)
    except json.JSONDecodeError as error:
        return BatchResult(None, None, f"行を JSON として読めません（{error}）")
    if not isinstance(row, dict):
        return BatchResult(None, None, "行が JSON のオブジェクトではありません")

    try:
        key = _key_of(row["request"])
    except (KeyError, IndexError, TypeError):
        key = None
    response = row.get("response") or {}
    usage = response.get("usageMetadata") or {}
    if row.get("status"):
        return BatchResult(key, None, str(row["status"]), usage)

    candidates = response.get("candidates") or []
    if not candidates:
        feedback = response.get("promptFeedback") or {}
        reason = feedback.get("blockReason") or "理由の記載なし"
        return BatchResult(key, None, f"回答がありません（{reason}）", usage)

    parts = (candidates[0].get("content") or {}).get("parts") or []
    text = "".join(part.get("text", "") for part in parts if not part.get("thought"))
    try:
        scenes = parse_scenes(text, characters)
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        # 出力の上限で切れると JSON が途中で終わる。finishReason で見分けられる
        reason = candidates[0].get("finishReason")
        message = (
            f"回答をシーンの形に戻せません"
            f"（finishReason={reason}、{type(error).__name__}: {error}）"
        )
        return BatchResult(key, None, message, usage)
    return BatchResult(key, scenes, None, usage)


def _key_of(request: dict) -> str:
    """request の本文のハッシュ値を返す。"""
    parts = request["contents"][0]["parts"]
    canonical = json.dumps(parts, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _rest_schema(schema: dict) -> dict:
    """スキーマを REST の形（型は大文字、項目の順つき）にする。

    同期の呼び出しでは SDK が同じ変換をしている。項目の順が変わると回答の
    書かれる順も変わるため、Batch でもそろえる。
    """
    converted = {**schema, "type": schema["type"].upper()}
    if "properties" in schema:
        converted["properties"] = {
            name: _rest_schema(child) for name, child in schema["properties"].items()
        }
        # SDK は項目が2つ以上のときだけ順を付ける
        if len(schema["properties"]) > 1:
            converted["propertyOrdering"] = list(schema["properties"])
    if "items" in schema:
        converted["items"] = _rest_schema(schema["items"])
    return converted
