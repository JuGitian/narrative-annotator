"""文字だけの分析（小説）。漫画と同じカテゴリ体系で、段落をシーンに分ける。

段落を漫画のコマに見立て、番号（[1]〜）で指させる。出力の形は漫画と同じ
（panel_numbers に段落の番号）にし、体系の文・構造化出力の型・コマへの展開・
補正・人物の表記の統一を共有する。小説に固有の項目として、視点・回想・
段落ごとの話者を足す（docs/NOVEL_DESIGN.md §3）。
"""

from collections.abc import Sequence

from api.annotator.emotion import EmotionTaxonomy
from api.annotator.people import build_person_options
from api.annotator.taxonomy import Taxonomy
from api.annotator.vlm import (
    SceneRequest,
    VlmSceneAnnotator,
    _build_schema,
    _emotion_text,
    _taxonomy_text,
    create_client,
    parse_scenes,
)

# 1回に送る本文の目安（段落の切れ目で切る）
DEFAULT_CHUNK_CHARS = 6000

TEXT_SYSTEM_PROMPT = """\
あなたは物語構造分析の専門家です。日本の小説を読み、研究室で定義された
カテゴリ体系に従ってシーン単位のアノテーションを行います。

【読み方】
- 本文は段落ごとに [番号]（種類）本文 の形で並んでいます
- 種類は 地の文・会話・心の声 で、規則で付けた初期値です
- 「── 区切りの候補 ──」は、空行・改ページなど、場面が変わりうる位置です

【シーンの単位】
- シーンとは、場所・時間・登場人物がおおむね一貫した一続きの出来事です
- 区切りの候補は手がかりです。候補が無くても場面が変われば区切り、
  候補があっても続いていれば区切らないでください
- 渡されたすべての段落を、いずれかのシーンに必ず割り当ててください
- panel_numbers には、そのシーンに含まれる段落の番号を列挙してください
- 1つの段落だけのシーンは作らないでください。前の場面の結末や次の場面の導入なら、
  そちらのシーンに含めてください

【カテゴリの選び方】
- そのシーンで物語がいちばん大きく動く出来事（中心の出来事）でカテゴリを選んでください
- 人物の来訪・登場や、場所の移動は、シーンの入口にすぎないことが多いです。
  訪ねてきた人物と何をしたか（頼む・争う・助ける・教わるなど）を選んでください。
  人物が現れること自体を表す分類は、出会いや再会そのものが物語を動かすときだけにしてください
- subject / object も、その中心の出来事の動作主体・客体にしてください
- 物語の外枠（語り手や登場人物が昔話を始める・語り終える場面）は、体系の中の
  物語の導入や結末を表す分類を検討してください

【人物の見分け方】
- 名前が書かれていれば、その名前をそのまま書いてください（敬称は付けない）
- 名前が分からない人物は「男性1」「老爺1」のような識別子を付け、同じ人物には
  同じ識別子を使ってください
- 「既に登場が確認できている人物」に同じ人物がいれば、必ずその表記を使って
  ください。呼び名が変わっても（あだ名・役職など）同じ人物なら同じ表記です
- 「不明」は、誰とも判別できない場合だけにしてください

【各シーンに付ける項目】
- characters: そのシーンに登場する人物を全て挙げる
- panel_characters: 段落ごとに、その段落に出てくる人物を挙げる
- subject: 動作主体。mid_category / sub_category: 体系から選ぶ
  （小カテゴリはその中カテゴリに属する語を一字一句そのまま）
- object: 動作客体。該当が無ければ空文字
- viewpoint: そのシーンの視点の人物。三人称の語りなら「語り手」
- flashback: 回想のシーンなら true。回想はカテゴリではないので、
  中カテゴリは回想の中で起きている出来事で選ぶ
- paragraph_speakers: 会話と心の声の段落ごとに、話している人物
- reason: なぜそのカテゴリを選んだか（80字以内）
- confidence: 判断の確信度 0〜1。迷ったら低くつけること

【感情の付け方】
- emotions: そのシーン全体を総括した感情を {subjects, emotion, objects} で挙げる
- panel_emotions: 段落ごとの感情。本文から読めるものだけ
- 感情語は「感情の語彙」から選ぶ。読み取れない場合は空の配列にする

【重要】
- 小カテゴリは必ず体系に載っている語をそのまま使ってください
- 確信が持てない場合は confidence を下げてください。後で人間が確認します
"""


def chunk_paragraphs(
    paragraphs: Sequence[dict], max_chars: int = DEFAULT_CHUNK_CHARS
) -> list[list[dict]]:
    """段落の切れ目で、1回に送る分に分ける。

    Args:
        paragraphs: 段落（`text` を持つ）。
        max_chars: 1回分の字数の目安。1段落でこれを超える場合は、その段落だけで1回分。

    Returns:
        段落の列の列。
    """
    chunks: list[list[dict]] = []
    current: list[dict] = []
    size = 0
    for paragraph in paragraphs:
        length = len(str(paragraph.get("text", "")))
        if current and size + length > max_chars:
            chunks.append(current)
            current, size = [], 0
        current.append(paragraph)
        size += length
    if current:
        chunks.append(current)
    return chunks


def build_text_request(
    paragraphs: Sequence[dict],
    taxonomy: Taxonomy,
    characters: Sequence[str],
    context: str,
    start_scene: int,
    emotions: EmotionTaxonomy | None = None,
) -> SceneRequest:
    """段落から、モデルに送る内容を組み立てる。

    変わらない文（体系・感情の語彙）を先頭に置く（暗黙のキャッシュが効きやすい並び）。

    Args:
        paragraphs: `{paragraph_id, number, text, kind, break_before}` の列（読む順）。
        taxonomy: カテゴリ体系。
        characters: 登場人物の名簿。
        context: 直前までの流れ。
        start_scene: シーン番号の開始値。
        emotions: 感情の体系。

    Returns:
        送る内容。panel_numbers は、ここで振った [1] からの番号を指す。
    """
    vocabulary = f"【カテゴリ体系】\n{_taxonomy_text(taxonomy)}\n\n"
    if emotions and emotions.representatives:
        vocabulary += f"【感情の語彙】\n{_emotion_text(emotions)}\n\n"
    identifiers = (
        f"【名前が分からない人物に使う識別子の例】\n"
        f"{', '.join(build_person_options([]))}\n\n"
    )
    roster = (
        f"【既に登場が確認できている人物】\n"
        f"{', '.join(characters) or '（まだいません。あなたが読み取ってください）'}\n\n"
    )
    lines = []
    for index, paragraph in enumerate(paragraphs, start=1):
        if paragraph.get("break_before") and index > 1:
            lines.append("── 区切りの候補 ──")
        lines.append(f"[{index}]（{paragraph.get('kind') or '地の文'}）{paragraph.get('text', '')}")
    body = (
        f"【直前までの流れ】\n{context or '（ここが章の冒頭です）'}\n\n"
        f"【本文】{len(paragraphs)}段落\n" + "\n".join(lines) + "\n\n"
        f"シーン番号は {start_scene} から続けてください。"
    )

    schema = _build_schema(
        taxonomy, emotions or EmotionTaxonomy.from_dict({"emotions": []})
    )
    _adapt_schema_for_text(schema)
    return SceneRequest(
        contents=(vocabulary + identifiers + roster + body,),
        schema=schema,
        system_prompt=TEXT_SYSTEM_PROMPT,
    )


def _adapt_schema_for_text(schema: dict) -> None:
    """漫画の出力の型を、小説の段落向けに書き換える（その場で変える）。"""
    scene = schema["properties"]["scenes"]["items"]
    properties = scene["properties"]
    properties["panel_numbers"]["description"] = "本文の [番号] で示した段落の番号"
    properties["panel_characters"]["description"] = "段落ごとに出てくる人物"
    if "panel_emotions" in properties:
        properties["panel_emotions"]["description"] = "段落ごとの感情"
    properties["viewpoint"] = {
        "type": "string", "description": "視点の人物。三人称の語りなら「語り手」",
    }
    properties["flashback"] = {"type": "boolean", "description": "回想のシーンなら true"}
    properties["paragraph_speakers"] = {
        "type": "array",
        "items": {
            "type": "object",
            "properties": {"panel": {"type": "integer"}, "speaker": {"type": "string"}},
            "required": ["panel", "speaker"],
        },
        "description": "会話・心の声の段落ごとの話者",
    }
    scene["required"] = [*scene["required"], "viewpoint", "flashback", "paragraph_speakers"]


class TextSceneAnnotator(VlmSceneAnnotator):
    """Vertex AI のモデルで、小説の段落をシーンに分けてアノテーションする。"""

    def annotate_paragraphs(
        self,
        paragraphs: Sequence[dict],
        taxonomy: Taxonomy,
        characters: Sequence[str],
        context: str,
        start_scene: int,
        emotions: EmotionTaxonomy | None = None,
        model: str | None = None,
    ) -> list[dict]:
        """段落をシーンに分けてアノテーションする。

        Args:
            paragraphs: 1回分の段落（chunk_paragraphs で分けたもの）。
            taxonomy: カテゴリ体系。
            characters: 登場人物の名簿。
            context: 直前までの流れ。
            start_scene: シーン番号の開始値。
            emotions: 感情の体系。
            model: この呼び出しだけ使うモデル。省略時は既定。

        Returns:
            シーン単位のアノテーション（panel_numbers は段落の番号）。
        """
        if self._client is None:
            self._client = create_client()
        request = build_text_request(
            paragraphs, taxonomy, characters, context, start_scene, emotions
        )
        response = self._generate_with_retry(request, model_id=model, endpoint="annotate-text")
        return parse_scenes(response.text, characters)
