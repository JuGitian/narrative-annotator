"""汎用 VLM によるシーン分割とアノテーション（知覚＋分類の一体型）。

将来 研究室データで学習したモデルに差し替える際は、この実装を
HybridSceneAnnotator（知覚は汎用 VLM、分類は自前）に置き換える
（docs/PHASE2_DESIGN.md §7）。

小カテゴリは構造化出力の enum で閉じられない（Vertex AI の enum 上限
225個に対し体系は227個）。体系をプロンプトに全文載せて自由文字列で
受け取り、api.annotator.repair で検証・補正する。
"""

import io
import json
import os
import time
from collections.abc import Sequence
from dataclasses import dataclass

from PIL import ImageDraw, ImageFont

from api.annotator.emotion import EmotionTaxonomy
from api.annotator.people import build_person_options, normalize_person
from api.annotator.taxonomy import Taxonomy
from api.annotator.usage import log_usage
from api.annotator.vertex import DEFAULT_MODEL, create_client

# 再試行の回数と待ち時間
# 一時的な失敗だけを短く再試行する。長く待つと呼び出し側（GAS）の
# 待ち時間上限を超え、サーバーは成功しているのに GAS が諦めて
# 二重に処理してしまう
MAX_ATTEMPTS = 2
RETRY_WAIT_SECONDS = 3

TEMPERATURE = 0.2

# 暗黙のキャッシュが効きやすい並びにする環境変数。既定（未設定）は今までの並び
CACHE_FRIENDLY_ENV_VAR = "ANNOTATOR_CACHE_FRIENDLY"

SYSTEM_PROMPT = """\
あなたは物語構造分析の専門家です。日本の漫画を読み、研究室で定義された
カテゴリ体系に従ってシーン単位のアノテーションを行います。

【読み方】
- 日本の漫画なので、コマは右上から左下へ読みます
- 各コマの左上に赤字でコマ番号が振ってあります

【シーンの単位】
- シーンとは、場所・時間・登場人物がおおむね一貫した一続きの出来事です
- 1シーンは通常2〜8コマです。1コマだけのシーンもあります
- 渡されたすべてのコマを、いずれかのシーンに必ず割り当ててください
- panel_numbers には、そのシーンに含まれるコマ番号を画像の赤字のまま
  列挙してください

【人物の見分け方】
- まず画像をよく見て、誰が描かれているかを判断してください
- 名前の手がかり: 台詞中の呼びかけ（「斉藤！」）、自己紹介、名札、
  表札、カルテや書類の文字、ナレーション
- 名前が読み取れたら、その名前をそのまま書いてください
  （姓だけで構いません。敬称は付けないでください）
- 名前が読み取れない場合は、見た目や役割から「男性1」「女性1」
  「医師1」「患者1」のような識別子を付けてください。同じ人物には
  作品を通して同じ識別子を使い、別人には別の番号を使ってください
- 「既に登場が確認できている人物」に同じ人物がいれば、必ずその表記を
  そのまま使ってください（表記を揺らさないでください）
- 「不明」は、人物が描かれていない、または誰とも判別できない場合だけに
  してください。安易に「不明」を選ばないでください

【各シーンに付ける項目】
- characters: そのシーンに登場する人物を全て挙げる
- panel_characters: コマごとに、そのコマに描かれている人物を挙げる。
  人物が描かれていないコマは空の配列にする
- subject: 動作主体。上記の見分け方で選ぶ
- mid_category: カテゴリ体系の中カテゴリから選ぶ
- sub_category: その中カテゴリに属する小カテゴリを一字一句そのまま書く
- object: 動作客体。主語と同じ選び方。該当が無ければ空文字
- reason: なぜそのカテゴリを選んだか（80字以内）
- confidence: 判断の確信度 0〜1。迷ったら低くつけること

【感情の付け方】
- emotions: そのシーン**全体を総括した**感情。誰が、どんな感情を、誰に
  向けているかを {subjects, emotion, objects} の形で挙げる
- panel_emotions: コマごとの感情。そのコマの絵と台詞から読めるものだけ
- 感情語は「感情の語彙」から選ぶ。載っていない語は使わない
- 同じ感情を複数人が同じ相手に向けているなら、subjects や objects に
  まとめて入れる（例: subjects=[斉藤, 院長], objects=[患者1, 患者2]）
- 感情の向かう相手がいない場合（一人で喜ぶ等）は objects を空にする
- 読み取れない場合は空の配列にする。**無理に当てはめないこと**

【重要】
- 小カテゴリは必ず体系に載っている語をそのまま使ってください。
  似た言葉を作らないでください
- 確信が持てない場合に無理に当てはめないでください。confidence を
  下げてください。後で人間が確認します
"""


@dataclass(frozen=True)
class SceneRequest:
    """モデルに送る1回分の内容。同期の呼び出しと Batch で共有する。

    Attributes:
        contents: 送る順に並べた本文。文字列は文、bytes は PNG 画像。
        schema: 構造化出力の JSON Schema。
        system_prompt: システムへの指示。
        temperature: 生成の温度。
        max_output_tokens: 出力のトークン数の上限。None なら上限をかけない。
    """

    contents: tuple[str | bytes, ...]
    schema: dict
    system_prompt: str = SYSTEM_PROMPT
    temperature: float = TEMPERATURE
    max_output_tokens: int | None = None


def cache_friendly_from_env() -> bool:
    """暗黙のキャッシュが効きやすい並びを使うか（既定は使わない）。"""
    value = os.environ.get(CACHE_FRIENDLY_ENV_VAR, "")
    return value.strip().lower() in ("1", "true", "on", "yes")


def build_scene_request(
    pages: Sequence[dict],
    taxonomy: Taxonomy,
    characters: Sequence[str],
    context: str,
    start_scene: int,
    emotions: EmotionTaxonomy | None = None,
    cache_friendly: bool = False,
) -> SceneRequest:
    """ページ群から、モデルに送る内容を組み立てる。

    暗黙のキャッシュは、呼び出しをまたいで先頭から一致する部分にだけ効く。
    cache_friendly では、変わらない文（体系・感情の語彙・識別子の例）を画像より
    前に出す。並べ替えるだけで、文は足しも落としもしない。

    Args:
        pages: `{"page", "image"(PIL), "panels":[{"koma","bbox"}]}` の列。
        taxonomy: カテゴリ体系。
        characters: 登場人物の名簿。
        context: 直前までの流れ。
        start_scene: シーン番号の開始値。
        emotions: 感情の体系。
        cache_friendly: 変わらない文を先頭に置くか。

    Returns:
        送る内容。
    """
    images = [_burn_panel_numbers(page["image"], page["panels"]) for page in pages]
    koma_numbers = [panel["koma"] for page in pages for panel in page["panels"]]

    # 作品と体系が同じなら変わらない文
    vocabulary = f"【カテゴリ体系】\n{_taxonomy_text(taxonomy)}\n\n"
    if emotions and emotions.representatives:
        vocabulary += f"【感情の語彙】\n{_emotion_text(emotions)}\n\n"
    identifiers = (
        f"【名前が読み取れない人物に使う識別子の例】\n"
        f"{', '.join(build_person_options([]))}\n\n"
    )
    # 呼び出しごとに変わる文
    roster = (
        f"【既に登場が確認できている人物】\n"
        f"{', '.join(characters) or '（まだいません。あなたが読み取ってください）'}\n"
        f"※同じ人物ならこの表記をそのまま使ってください\n\n"
    )
    current = (
        f"【直前までの流れ】\n{context or '（ここが話の冒頭です）'}\n\n"
        f"【今回の画像】{len(pages)}枚（読む順に並んでいます）\n"
        f"含まれるコマ番号: {', '.join(map(str, koma_numbers))}\n"
        f"シーン番号は {start_scene} から続けてください。"
    )

    if cache_friendly:
        contents = (vocabulary + identifiers, *images, roster + current)
    else:
        contents = (*images, vocabulary + roster + identifiers + current)
    schema = _build_schema(
        taxonomy, emotions or EmotionTaxonomy.from_dict({"emotions": []})
    )
    return SceneRequest(contents=contents, schema=schema)


def parse_scenes(text: str, characters: Sequence[str]) -> list[dict]:
    """モデルの回答（JSON）をシーンの列にする。

    Args:
        text: 回答の JSON。
        characters: 登場人物の名簿。

    Returns:
        シーン単位のアノテーション。
    """
    scenes = json.loads(text)["scenes"]
    # 表記ゆれのまま返すと名簿が「斉藤」「斉藤さん」に分かれてしまう
    for scene in scenes:
        for key in ("subject", "object"):
            scene[key] = normalize_person(scene.get(key, ""), characters)
    return scenes


class VlmSceneAnnotator:
    """Vertex AI の VLM でシーン分割とアノテーションを行う。"""

    def __init__(self, model_id: str | None = None) -> None:
        """アノテーターを作る。

        Args:
            model_id: 使うモデル。省略時は環境変数 ANNOTATOR_MODEL の値。
        """
        self._model_id = model_id or DEFAULT_MODEL
        self._client = None

    @property
    def model_id(self) -> str:
        """付けた注釈に記録するモデル識別子。"""
        return self._model_id

    def annotate_pages(
        self,
        pages: Sequence[dict],
        taxonomy: Taxonomy,
        characters: Sequence[str],
        context: str,
        start_scene: int,
        emotions: "EmotionTaxonomy | None" = None,
        model: str | None = None,
    ) -> list[dict]:
        """ページ群をシーンに分割してアノテーションする。

        Args:
            pages: `{"page", "image"(PIL), "panels":[{"koma","bbox"}]}` の列。
            taxonomy: カテゴリ体系。
            characters: 登場人物の名簿。
            context: 直前までの流れ（前後関係の判断に使う）。
            start_scene: シーン番号の開始値。話ごとに1から振り直すため
                呼び出し側が決める。
            emotions: 感情の体系。渡すと感情の項目も推定させる。
            model: この呼び出しだけ使うモデル（作品ごとの指定）。省略時は既定。

        Returns:
            シーン単位のアノテーション（panel_numbers を含む）。
        """
        if self._client is None:
            self._client = create_client()

        request = build_scene_request(
            pages, taxonomy, characters, context, start_scene, emotions,
            cache_friendly=cache_friendly_from_env(),
        )
        response = self._generate_with_retry(request, model_id=model)
        return parse_scenes(response.text, characters)

    def _generate_with_retry(
        self, request: SceneRequest, model_id: str | None = None, endpoint: str = "annotate",
        max_attempts: int = MAX_ATTEMPTS,
    ):
        """一時的な失敗を再試行しながら生成する。

        Args:
            request: 送る内容。
            model_id: この呼び出しだけ使うモデル（作品ごとの指定）。省略時は既定。
            endpoint: 使用量のログに残す呼び出し元。
            max_attempts: 試す回数。費用の上限を守る呼び出しは 1（呼び直した分は見込みの外になるため）。
        """
        from google.genai import types

        model = model_id or self._model_id

        contents = [
            types.Part.from_bytes(data=part, mime_type="image/png")
            if isinstance(part, bytes) else part
            for part in request.contents
        ]
        last_error: Exception | None = None
        for attempt in range(max_attempts):
            try:
                response = self._client.models.generate_content(
                    model=model,
                    contents=contents,
                    config=types.GenerateContentConfig(
                        system_instruction=request.system_prompt,
                        response_mime_type="application/json",
                        response_schema=request.schema,
                        temperature=request.temperature,
                        max_output_tokens=request.max_output_tokens,
                    ),
                )
                log_usage(model, endpoint, response)
                return response
            except Exception as error:  # noqa: BLE001
                last_error = error
                # レート制限はここで粘らず呼び出し側のバックオフに任せる
                if _is_rate_limited(error) or attempt >= max_attempts - 1:
                    break
                time.sleep(RETRY_WAIT_SECONDS)
        raise last_error  # type: ignore[misc]


def _is_rate_limited(error: Exception) -> bool:
    """レート制限（429）による失敗か判定する。

    Args:
        error: 発生した例外。

    Returns:
        レート制限なら True。
    """
    text = str(error)
    return "429" in text or "RESOURCE_EXHAUSTED" in text


def _burn_panel_numbers(image, panels: Sequence[dict]) -> bytes:
    """ページ画像にコマ枠とコマ番号を焼き込んで PNG にする。

    シートが持つコマ番号をそのまま描くので、モデルの回答をシートの行へ
    そのまま対応づけられる。

    Args:
        image: ページの PIL 画像。
        panels: `{"koma", "bbox"}` の列。

    Returns:
        PNG のバイト列。
    """
    canvas = image.convert("RGB")
    draw = ImageDraw.Draw(canvas)
    font_size = max(28, canvas.width // 26)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", font_size)
    except OSError:
        font = ImageFont.load_default()

    for panel in panels:
        x, y, w, h = panel["bbox"]
        left, top = x * canvas.width, y * canvas.height
        draw.rectangle(
            [left, top, (x + w) * canvas.width, (y + h) * canvas.height],
            outline="red", width=4,
        )
        draw.text((left + 8, top + 6), str(panel["koma"]), fill="red", font=font)

    buffer = io.BytesIO()
    canvas.save(buffer, format="PNG")
    return buffer.getvalue()


def _taxonomy_text(taxonomy: Taxonomy) -> str:
    """カテゴリ体系をプロンプト用のテキストにする。

    分析者の判断の目安（`_category_notes`）があれば後ろに添える。名前だけでは
    使い分けが分からないカテゴリの取り違えを減らすため。
    """
    lines = [
        f"[{taxonomy.domain_of(mid)}] {mid}: " + " / ".join(taxonomy.subs_of(mid))
        for mid in taxonomy.mid_categories
    ]
    if taxonomy.notes:
        lines += ["", "【判断の目安】（分析者による使い分けの説明。迷ったらこれに従う）"]
        lines += [f"- {name}: {text}" for name, text in taxonomy.notes.items()]
    return "\n".join(lines)


def _emotion_text(emotions: EmotionTaxonomy) -> str:
    """感情の語彙をプロンプト用のテキストにする。

    代表語彙だけでは判断材料が薄いので、類義語彙も並べる。出力できるのは
    代表語彙だけ（enum で閉じている）なので、類義語彙は「どの代表語彙を
    選ぶか」の手がかりとして働く。

    Args:
        emotions: 感情の体系。

    Returns:
        「代表語彙: 類義語彙, …」を1行ずつ並べたテキスト。
    """
    lines = []
    for representative in emotions.representatives:
        synonyms = [
            word for word, rep in emotions.by_word.items()
            if rep == representative and word != representative
        ]
        lines.append(
            representative + (f"（{', '.join(synonyms)}）" if synonyms else "")
        )
    return "\n".join(lines)


def _emotion_entry_schema(emotions: EmotionTaxonomy) -> dict:
    """感情1件のスキーマ。

    感情語は代表語彙で閉じる。代表語彙は73語で構造化出力の選択肢上限
    （225）に収まるため、小カテゴリと違って体系外の語が出ない。

    Args:
        emotions: 感情の体系。

    Returns:
        JSON Schema の断片。
    """
    return {
        "type": "object",
        "properties": {
            "subjects": {
                "type": "array", "items": {"type": "string"},
                "description": "感情を抱いている人物。複数可",
            },
            "emotion": {"type": "string", "enum": emotions.representatives},
            "objects": {
                "type": "array", "items": {"type": "string"},
                "description": "感情の向かう相手。いなければ空",
            },
        },
        "required": ["subjects", "emotion", "objects"],
    }


def _build_schema(taxonomy: Taxonomy, emotions: EmotionTaxonomy) -> dict:
    """構造化出力のスキーマを作る。

    中カテゴリと感情語は enum で閉じる。感情の代表語彙は73語で構造化出力の
    選択肢上限（225）に収まるため、体系外の語が出ない。

    人物名は名簿を前提にできない（人手で名簿を作らずに分析できる必要がある）
    ため自由文字列で受け取り、normalize_person で既知の表記へ寄せる。
    小カテゴリは enum 上限を超えるため同じく自由文字列で受け取り、あとで
    検証・補正する。

    Args:
        taxonomy: カテゴリ体系。
        emotions: 感情の体系。空なら感情の項目を要求しない。

    Returns:
        JSON Schema。
    """
    scene_properties: dict = {
        "scene": {"type": "integer"},
        "panel_numbers": {
            "type": "array", "items": {"type": "integer"},
            "description": "画像に赤字で振られたコマ番号",
        },
        "summary": {"type": "string"},
        "characters": {
            "type": "array", "items": {"type": "string"},
            "description": "このシーンに登場する人物",
        },
        "panel_characters": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "panel": {"type": "integer"},
                    "characters": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["panel", "characters"],
            },
            "description": "コマごとに描かれている人物",
        },
        "subject": {
            "type": "string",
            "description": "動作主体の人物名または識別子",
        },
        "mid_category": {"type": "string", "enum": taxonomy.mid_categories},
        "sub_category": {
            "type": "string",
            "description": "カテゴリ体系の小カテゴリ名をそのまま",
        },
        "object": {"type": "string"},
        "reason": {"type": "string"},
        "confidence": {"type": "number"},
    }
    required = [
        "scene", "panel_numbers", "summary", "characters", "panel_characters",
        "subject", "mid_category", "sub_category", "object",
        "reason", "confidence",
    ]

    # 感情は体系が渡されたときだけ要求する。語彙が無いと選択肢を作れない
    if emotions.representatives:
        entry = _emotion_entry_schema(emotions)
        scene_properties["emotions"] = {
            "type": "array", "items": entry,
            "description": "シーン全体を総括した感情",
        }
        scene_properties["panel_emotions"] = {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "panel": {"type": "integer"},
                    "emotions": {"type": "array", "items": entry},
                },
                "required": ["panel", "emotions"],
            },
            "description": "コマごとの感情",
        }
        required.extend(["emotions", "panel_emotions"])

    return {
        "type": "object",
        "properties": {
            "scenes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": scene_properties,
                    "required": required,
                },
            }
        },
        "required": ["scenes"],
    }
