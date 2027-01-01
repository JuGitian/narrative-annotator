"""背景史の AI 下書き（JUL-650）。

本編のシーンが、登場人物の背景史（過去の物語）のどの連鎖に当たるかと、背景史の 4 要素
（物語内容・描写手法・機能・受容過程）の大・小カテゴリを、AI が下書きとして付ける。
人が確かめて確定する前提なので、語彙の外の語は値に入れず、印（review）にして返す。

送るのはシートにある文字の情報だけ（本編シーンの構造の値・あらすじ・人物の背景史の物語の文章・
今ある連鎖）。画像は送らない（費用と送るデータを減らすため。全体 PMO の決め: 案 A）。
"""

import json
from collections.abc import Sequence

from api.annotator.vlm import SceneRequest, VlmSceneAnnotator, create_client

# 背景史の 4 要素（GAS の BACKGROUND_ELEMENTS と同じ順・同じ鍵）
BACKGROUND_ELEMENT_KEYS = ("content", "method", "function", "acceptance")
BACKGROUND_ELEMENT_LABELS = {
    "content": "物語内容", "method": "描写手法", "function": "機能", "acceptance": "受容過程",
}

# 構造化出力の enum の選択肢の上限。超えるときは enum を付けず、答えを検証で絞る
MAX_ENUM_CHOICES = 225

BACKGROUND_SYSTEM_PROMPT = """\
あなたは物語構造分析の専門家です。漫画・小説の本編のシーンが、登場人物の「背景史」に
当たるかを判断し、当たるなら研究室で定義された背景史のカテゴリを付けます。

【背景史とは】
- 本編に出てくる人物が、本編より前に経験してきた出来事を、ここでは背景史と呼びます
- 本編のシーンが、ある人物の過去の物語を描いたり、思い出させたり、その過去が今に響いたりするとき、
  そのシーンはその人物の背景史の連鎖に当たります

【判断のしかた】
- 「当てるシーン」ごとに、背景史に当たるかを判断してください
- 当たらないシーンは none を true にし、links は空にしてください。多くのシーンは背景史に当たりません。
  手がかりが弱いときは、無理に付けずに none にしてください
- 当たるときは、どの連鎖か（今ある連鎖の ID。無ければ新しい連鎖の主体と名前）と、4 要素の大・小を付けます
- 1 つのシーンが、複数の人物の連鎖に当たることもあります

【カテゴリの選び方】
- 大カテゴリ・小カテゴリは、要素ごとの語彙の語を一字一句そのまま使ってください
- 小カテゴリは、選んだ大カテゴリの下にある語から選んでください
- 当てはまる語が無い要素は、空の配列にしてください
- reason に、なぜそう判断したかを 80 字以内で書いてください
- confidence は確信度 0〜1。迷ったら低くつけてください。後で人間が確認します
"""


def _vocabulary_text(vocab: dict) -> str:
    """要素ごとの語彙を、説明つきの文にする。"""
    lines = []
    for key in BACKGROUND_ELEMENT_KEYS:
        element = vocab["elements"].get(key) or {"majors": [], "minors": {}}
        lines.append(f"■ {BACKGROUND_ELEMENT_LABELS[key]}（{key}）")
        notes = element.get("notes") or {}
        minor_notes = element.get("minorNotes") or {}
        for major in element.get("majors", []):
            description = (notes.get(major) or {}).get("description", "")
            lines.append(f"- 大: {major}" + (f" … {description}" if description else ""))
            for minor in (element.get("minors") or {}).get(major, []):
                minor_description = (minor_notes.get(minor) or {}).get("description", "")
                lines.append(f"  - 小: {minor}" + (f" … {minor_description}" if minor_description else ""))
    return "\n".join(lines)


def _scene_line(scene: dict) -> str:
    """本編シーンを 1 行にする。"""
    parts = [
        f"[S{scene.get('no')}]",
        f"{scene.get('volume', '')} {scene.get('title', '')}".strip(),
        f"主語: {scene.get('subject', '') or '－'}",
        f"物語: {scene.get('mid', '') or '－'} / {scene.get('sub', '') or '－'}",
    ]
    if scene.get("object"):
        parts.append(f"目的語: {scene['object']}")
    if scene.get("summary"):
        parts.append(f"あらすじ: {scene['summary']}")
    return "  ".join(parts)


def _example_text(example: dict) -> str:
    """見本（人が付けた答え）を文にする。"""
    lines = [_scene_line(example["scene"])]
    if example.get("none"):
        lines.append("  → 背景史に当たらない（none）")
    for link in example.get("links", []):
        values = "; ".join(
            f"{BACKGROUND_ELEMENT_LABELS[key]} 大={','.join((link.get(key) or {}).get('majors', [])) or '－'}"
            f" 小={','.join((link.get(key) or {}).get('minors', [])) or '－'}"
            for key in BACKGROUND_ELEMENT_KEYS
        )
        lines.append(f"  → 連鎖 {link.get('chain', '')}: {values}")
    return "\n".join(lines)


def _element_schema(element: dict) -> dict:
    """1 つの要素の大・小の出力の型。選択肢が多すぎる・空なら enum を付けない。"""
    majors = list(element.get("majors", []))
    minors = [minor for major in majors for minor in (element.get("minors") or {}).get(major, [])]

    def items(choices: list[str]) -> dict:
        if 0 < len(choices) <= MAX_ENUM_CHOICES:
            return {"type": "string", "enum": choices}
        return {"type": "string"}

    return {
        "type": "object",
        "properties": {
            "majors": {"type": "array", "items": items(majors)},
            "minors": {"type": "array", "items": items(minors)},
        },
        "required": ["majors", "minors"],
    }


def _build_background_schema(vocab: dict) -> dict:
    """出力の型。シーンごとに none と、連鎖の候補の並び。"""
    elements = {
        key: _element_schema(vocab["elements"].get(key) or {"majors": [], "minors": {}})
        for key in BACKGROUND_ELEMENT_KEYS
    }
    link = {
        "type": "object",
        "properties": {
            "chain_id": {"type": "string", "description": "今ある連鎖の ID。新しい連鎖なら空文字"},
            "new_chain_subject": {"type": "string", "description": "新しい連鎖の背景史主体。今ある連鎖なら空文字"},
            "new_chain_name": {"type": "string", "description": "新しい連鎖の名前。今ある連鎖なら空文字"},
            **elements,
            "reason": {"type": "string"},
            "confidence": {"type": "number"},
        },
        "required": ["chain_id", "new_chain_subject", "new_chain_name", *BACKGROUND_ELEMENT_KEYS,
                     "reason", "confidence"],
    }
    return {
        "type": "object",
        "properties": {
            "scenes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "no": {"type": "integer", "description": "当てるシーンの通し番号（[S番号] の番号）"},
                        "none": {"type": "boolean", "description": "背景史に当たらなければ true"},
                        "links": {"type": "array", "items": link},
                    },
                    "required": ["no", "none", "links"],
                },
            }
        },
        "required": ["scenes"],
    }


def build_background_request(
    work: str,
    vocab: dict,
    scenes: Sequence[dict],
    stories: Sequence[dict],
    chains: Sequence[dict],
    examples: Sequence[dict],
    max_output_tokens: int | None = None,
) -> SceneRequest:
    """送る内容を組み立てる。変わらない文（語彙・見本）を先頭に置く（暗黙のキャッシュが効きやすい並び）。

    Args:
        work: 作品名。
        vocab: 背景史の語彙（GAS の readBackgroundVocabulary の elements の形）。
        scenes: 本編シーン。target が true のものを当てる。ほかは前後の手がかり。
        stories: 人物の背景史の物語 `{character, scene, text}`。
        chains: 今ある連鎖 `{id, subject, name}`。当てるシーンに付いた行は、呼び出し側で除く。
        examples: 見本 `{scene, none, links}`。答え合わせに使う行は入れない。
        max_output_tokens: 出力のトークン数の上限（GAS が費用の見込みに使った値）。None なら上限をかけない。

    Returns:
        送る内容。
    """
    vocabulary = f"【背景史の語彙】\n{_vocabulary_text(vocab)}\n\n"
    shown = "\n\n".join(_example_text(example) for example in examples)
    samples = f"【見本（人が付けた答え）】\n{shown}\n\n" if shown else ""
    story_lines = "\n".join(
        f"- {story.get('character', '')}（{story.get('scene', '')}）: {story.get('text', '')}" for story in stories
    )
    chain_lines = "\n".join(
        f"- {chain.get('id', '')}: {chain.get('subject', '')} ／ {chain.get('name', '')}" for chain in chains
    )
    targets = [scene for scene in scenes if scene.get("target")]
    body = (
        f"【作品】{work}\n\n"
        f"【人物の背景史の物語】\n{story_lines or '（ありません）'}\n\n"
        f"【今ある連鎖】\n{chain_lines or '（まだありません）'}\n\n"
        f"【本編のシーン】（「当てる」の印のあるシーンだけを判断し、ほかは前後の手がかりにしてください）\n"
        + "\n".join(("当てる " if scene.get("target") else "参考   ") + _scene_line(scene) for scene in scenes)
        + f"\n\n当てるシーンは {len(targets)} 個です: "
        + ", ".join(f"S{scene.get('no')}" for scene in targets)
    )
    return SceneRequest(
        contents=(vocabulary + samples + body,),
        schema=_build_background_schema(vocab),
        system_prompt=BACKGROUND_SYSTEM_PROMPT,
        max_output_tokens=max_output_tokens,
    )


def _review(vocab: dict, key: str, majors: list[str], minors: list[str]) -> tuple[list[str], list[str], list[dict]]:
    """1 つの要素の答えを語彙で絞る。語彙外の語は値に入れず、印にする（GAS の backgroundReview と同じ種類）。

    Returns:
        (残す大, 残す小, 印)。
    """
    element = vocab["elements"].get(key) or {"majors": [], "minors": {}}
    own_minors = element.get("minors") or {}
    parents: dict[str, list[str]] = {}
    for major in element.get("majors", []):
        for minor in own_minors.get(major, []):
            parents.setdefault(minor, []).append(major)

    def in_other(word: str, is_minor: bool) -> bool:
        for other in BACKGROUND_ELEMENT_KEYS:
            if other == key:
                continue
            other_element = vocab["elements"].get(other) or {"majors": [], "minors": {}}
            other_minors = other_element.get("minors") or {}
            if not is_minor and word in other_minors:
                return True
            if is_minor and any(word in words for words in other_minors.values()):
                return True
        return False

    kept_majors: list[str] = []
    kept_minors: list[str] = []
    marks: list[dict] = []
    for word in dict.fromkeys(majors):
        if word in own_minors:
            kept_majors.append(word)
        else:
            marks.append({"element": key, "word": word,
                          "kind": "other_element" if in_other(word, False) else "unknown_major"})
    for word in dict.fromkeys(minors):
        if word in parents:
            if any(parent in kept_majors for parent in parents[word]):
                kept_minors.append(word)
            else:
                marks.append({"element": key, "word": word, "kind": "missing_parent"})
        else:
            marks.append({"element": key, "word": word,
                          "kind": "other_element" if in_other(word, True) else "unknown_minor"})
    return kept_majors, kept_minors, marks


def parse_background(
    text: str, vocab: dict, chain_ids: Sequence[str], target_nos: Sequence[int]
) -> list[dict]:
    """モデルの回答を検証して、当てるシーンごとの下書きにする。

    - 当てるシーンに無い番号は捨てる。答えの無い当てるシーンは none=None（判断なし）で返す
    - none が true のシーンは links を空にする
    - 語彙外の語は値に入れず、review の印にする
    - 今ある連鎖に無い ID は、新しい連鎖の主体と名前があれば新しい連鎖の候補にし、無ければ捨てる
    - 大が 1 つも残らない候補は捨てる

    Args:
        text: 回答の JSON。
        vocab: 背景史の語彙。
        chain_ids: 今ある連鎖の ID。
        target_nos: 当てるシーンの通し番号（返す順）。

    Returns:
        `{no, none, links}` の並び。links は `{chain_id, new_chain_subject, new_chain_name,
        content, method, function, acceptance, reason, confidence, review}`。
    """
    known_chains = set(chain_ids)
    answers: dict[int, dict] = {}
    for scene in json.loads(text).get("scenes", []):
        try:
            no = int(scene.get("no"))
        except (TypeError, ValueError):
            continue
        if no in target_nos and no not in answers:
            answers[no] = scene

    result = []
    for no in target_nos:
        answer = answers.get(no)
        if answer is None:
            result.append({"no": no, "none": None, "links": []})
            continue
        if answer.get("none"):
            result.append({"no": no, "none": True, "links": []})
            continue
        links = []
        for link in answer.get("links") or []:
            chain_id = str(link.get("chain_id") or "").strip()
            subject = str(link.get("new_chain_subject") or "").strip()
            name = str(link.get("new_chain_name") or "").strip()
            if chain_id in known_chains:
                subject, name = "", ""
            elif subject and name:
                chain_id = ""
            else:
                continue
            out = {"chain_id": chain_id, "new_chain_subject": subject, "new_chain_name": name}
            review: list[dict] = []
            for key in BACKGROUND_ELEMENT_KEYS:
                values = link.get(key) or {}
                majors, minors, marks = _review(
                    vocab, key,
                    [str(word).strip() for word in values.get("majors") or [] if str(word).strip()],
                    [str(word).strip() for word in values.get("minors") or [] if str(word).strip()],
                )
                out[key] = {"majors": majors, "minors": minors}
                review.extend(marks)
            if not any(out[key]["majors"] for key in BACKGROUND_ELEMENT_KEYS):
                continue
            try:
                confidence = float(link.get("confidence"))
            except (TypeError, ValueError):
                confidence = 0.0
            out["reason"] = str(link.get("reason") or "")
            out["confidence"] = min(1.0, max(0.0, confidence))
            out["review"] = review
            links.append(out)
        result.append({"no": no, "none": False, "links": links})
    return result


class BackgroundInputTooLarge(ValueError):
    """入力が、GAS が費用の見込みに使った上限（max_input_tokens）を超えるとき。呼ばずに断る。"""


def background_input_bytes(request: SceneRequest) -> int:
    """送る入力の UTF-8 のバイト数（指示の文・本文・出力の型）。トークンは 1 バイト以上なので、トークン数の上限になる。"""
    texts = [request.system_prompt, *(part for part in request.contents if isinstance(part, str))]
    texts.append(json.dumps(request.schema, ensure_ascii=False))
    return sum(len(text.encode("utf-8")) for text in texts)


class BackgroundAnnotator(VlmSceneAnnotator):
    """Vertex AI のモデルで、背景史の下書きを付ける（文字だけ）。"""

    def annotate_background(
        self,
        work: str,
        vocab: dict,
        scenes: Sequence[dict],
        stories: Sequence[dict],
        chains: Sequence[dict],
        examples: Sequence[dict],
        model: str | None = None,
        max_output_tokens: int | None = None,
        max_input_tokens: int | None = None,
    ) -> list[dict]:
        """当てるシーンごとの下書きを返す（parse_background の形）。

        Args:
            work: 作品名。
            vocab: 背景史の語彙。
            scenes: 本編シーン（target の印つき）。
            stories: 人物の背景史の物語。
            chains: 今ある連鎖。
            examples: 見本。
            model: この呼び出しだけ使うモデル。省略時は既定。
            max_output_tokens: 出力のトークン数の上限（GAS が費用の見込みに使った値）。
            max_input_tokens: 入力のトークン数の上限（GAS が費用の見込みに使った値）。

        Returns:
            下書きの並び。

        Raises:
            BackgroundInputTooLarge: 入力がその上限を超えるとき（呼ばない）。
        """
        if self._client is None:
            self._client = create_client()
        request = build_background_request(work, vocab, scenes, stories, chains, examples, max_output_tokens)
        if max_input_tokens is not None:
            size = background_input_bytes(request)
            if size > max_input_tokens:
                raise BackgroundInputTooLarge(
                    f"入力（{size} バイト）が、費用の見込みの上限（{max_input_tokens}）を超えます。呼んでいません"
                )
        # 呼び直すと、GAS が押さえた見込みの外の費用がかかるので、1 回だけ試す
        response = self._generate_with_retry(
            request, model_id=model, endpoint="annotate-background", max_attempts=1
        )
        targets = [int(scene["no"]) for scene in scenes if scene.get("target")]
        return parse_background(response.text, vocab, [str(chain.get("id", "")) for chain in chains], targets)
