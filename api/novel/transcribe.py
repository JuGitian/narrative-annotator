"""小説のページ画像と PDF を、画像を見るモデルで文字に起こす（docs/NOVEL_DESIGN.md §1・§4）。

流れ: ファイル → ページ画像（見開きは右・左に分ける）→ ページごとに文字起こし
→ 青空文庫の形の文字列 → aozora.py の段落化。段落化を TXT と共有するので、
結果は TXT を取り込んだときと同じ形になる。

ルビは青空文庫と同じ「｜漢字《かんじ》」でモデルに書かせ、段落化で読みに分ける。
文字の層のある横書きの PDF は、先に pdf_text.py で読む（読めないものだけここで起こす）。
"""

import io
import json
import re
import threading
from collections.abc import Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import PurePosixPath

from PIL import Image, ImageOps

from api.annotator.vlm import SceneRequest, VlmSceneAnnotator, create_client
from api.novel.aozora import NovelDocument, parse_aozora
from api.novel.names import apply_fixes, name_fixes
from api.pdf_split import render_pdf_pages

IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg", ".webp")
PDF_SUFFIX = ".pdf"

# 見開きに分けた後の、1ページの長辺 px。ルビが読める大きさにする
PAGE_LONG_EDGE = 2000
# PDF を画像にするときの長辺 px。見開きは分けた後に PAGE_LONG_EDGE に近くなる
PDF_LONG_EDGE = 2800
# 1回の依頼で起こすページ数（見開きに分けた後）の上限。呼び出し側の待ち時間に収める
MAX_PAGES_PER_CALL = 24
# 同時に送るページ数
PARALLEL_CALLS = 4

# 幅が高さのこの倍を超えたら見開きとみなす
SPREAD_ASPECT = 1.1
# のど（見開きの綴じ目）を探す範囲。中央から幅のこの割合まで
GUTTER_SEARCH = 0.03

BODY = "body"
HEADING = "heading"
BREAK = "break"

TRANSCRIBE_SYSTEM_PROMPT = """\
あなたは日本語の書籍の文字起こしの専門家です。小説の1ページの画像を、
印刷されているとおりに文字に起こします。

【読む順】
- 縦書きは、右の行から左の行へ、各行は上から下へ読みます

【書き方】
- 印刷された字をそのまま書いてください。漢字と仮名の使い分け・送り仮名・
  旧仮名遣い・誤植も直さず、要約も補完もしないでください
- blocks に、段落ごとに1つずつ、読む順に入れてください。行の折り返しでは
  分けず、1つの段落は改行を入れずにつなげてください
- 段落の始まりは、行頭の字下げか、会話のかぎ括弧で見分けます
- 行頭の字下げの空白は書かないでください
- ルビ（漢字の右の小さい仮名）は ｜漢字《かんじ》 の形で、付いている文字の
  直後に書いてください。ルビの無い漢字に読みを付けないでください
- 本文に二重の山括弧が印刷されていれば ≪ ≫ と書いてください
- 読めない字は 〓 と書いてください

【kind】
- body: 本文の段落
- heading: 章や節の見出し
- break: 段落の間の空行や、＊ などの区切りの記号（text は空にする）
- ページ番号・柱（余白の書名や章名）・奥付は書かないでください

【continues_from_previous】
- 最初の段落が前のページからの続き（1行目に字下げが無く、かぎ括弧でも
  始まらない）なら true、そうでなければ false

文字の無いページでは blocks を空にしてください。
"""

_SCHEMA = {
    "type": "object",
    "properties": {
        "continues_from_previous": {"type": "boolean"},
        "blocks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": [BODY, HEADING, BREAK]},
                    "text": {"type": "string"},
                },
                "required": ["kind", "text"],
            },
        },
    },
    "required": ["continues_from_previous", "blocks"],
}


class TranscriptionError(RuntimeError):
    """文字起こしの答えが得られなかった（途中で切れた・止められたなど）。"""


@dataclass(frozen=True)
class Block:
    """ページの中の1まとまり。

    Attributes:
        kind: BODY・HEADING・BREAK のどれか。
        text: ルビを ｜漢字《かんじ》 で書いた文字列。
    """

    kind: str
    text: str


@dataclass(frozen=True)
class PageText:
    """1ページの文字起こし。

    Attributes:
        blocks: 読む順のまとまり。
        continues: 最初の段落が前のページからの続きか。
    """

    blocks: tuple[Block, ...]
    continues: bool = False


def needs_transcription(filename: str) -> bool:
    """文字起こしが要る形式（画像・PDF）か。"""
    suffix = PurePosixPath(filename).suffix.lower()
    return suffix == PDF_SUFFIX or suffix in IMAGE_SUFFIXES


def load_page_images(
    data: bytes, filename: str, page_range: tuple[int, int] | None = None
) -> list[Image.Image]:
    """画像か PDF を、読む順のページ画像にする。見開きは右・左の順に分ける。

    Args:
        data: ファイルの中身。
        filename: ファイル名（拡張子で形式を決める）。
        page_range: PDF の（開始, 終了）ページ。両端を含み、1 から数える。

    Returns:
        グレースケールのページ画像。

    Raises:
        ValueError: 開けない、ページが無い、または1回の上限を超える場合。
    """
    pages: list[Image.Image] = []
    for sheet in _open_sheets(data, filename, page_range):
        pages.extend(_shrink(page) for page in split_spread(_to_gray(sheet)))
        if len(pages) > MAX_PAGES_PER_CALL:
            raise ValueError(
                f"1回に起こせるのは {MAX_PAGES_PER_CALL} ページまでです"
                "（見開きは 2 ページと数えます）。page_range で分けてください"
            )
    if not pages:
        raise ValueError(f"指定の範囲にページがありません: {page_range}")
    return pages


def _open_sheets(
    data: bytes, filename: str, page_range: tuple[int, int] | None
) -> Iterator[Image.Image]:
    """ファイルを、保存されている単位（見開きなら見開き）の画像にする。"""
    if PurePosixPath(filename).suffix.lower() == PDF_SUFFIX:
        for page in render_pdf_pages(
            data, page_range=page_range, target_long_edge=PDF_LONG_EDGE
        ):
            yield page.image
        return
    try:
        # スマートフォンの写真は、向きが EXIF にだけ入っている
        image = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
    except (OSError, Image.DecompressionBombError) as error:
        raise ValueError(f"画像を開けません: {error}") from error
    yield image


def _to_gray(image: Image.Image) -> Image.Image:
    """グレースケールにする。透明な部分は白い紙とみなす。"""
    if image.has_transparency_data:
        rgba = image.convert("RGBA")
        paper = Image.new("RGBA", rgba.size, "white")
        image = Image.alpha_composite(paper, rgba)
    return image.convert("L")


def _shrink(image: Image.Image) -> Image.Image:
    """長辺を PAGE_LONG_EDGE 以下にする（小さい画像はそのまま）。"""
    scale = PAGE_LONG_EDGE / max(image.size)
    if scale >= 1:
        return image
    return image.resize((round(image.width * scale), round(image.height * scale)))


def split_spread(image: Image.Image) -> list[Image.Image]:
    """見開きなら、右のページ・左のページの順に分ける（縦書きの読む順）。

    中央が文字に当たらないよう、中央付近で最も白い列で切る。

    Args:
        image: グレースケールの画像。

    Returns:
        ページ画像。見開きでなければ、そのまま1枚。
    """
    width, height = image.size
    if width <= height * SPREAD_ASPECT:
        return [image]
    center = width // 2
    margin = round(width * GUTTER_SEARCH)
    # 高さを 1 px に縮めると、列ごとの平均の明るさになる
    columns = image.resize((width, 1), Image.Resampling.BOX)
    cut = max(
        range(center - margin, center + margin + 1),
        key=lambda x: (columns.getpixel((x, 0)), -abs(x - center)),
    )
    return [image.crop((cut, 0, width, height)), image.crop((0, 0, cut, height))]


def parse_page_text(text: str | None) -> PageText:
    """モデルの回答（JSON）を読む。

    Args:
        text: 回答の JSON。

    Returns:
        1ページの文字起こし。

    Raises:
        TranscriptionError: 空、または途中で切れて読めない場合。
    """
    try:
        answer = json.loads(text or "")
        blocks = tuple(Block(str(b["kind"]), str(b["text"])) for b in answer["blocks"])
        return PageText(blocks, bool(answer.get("continues_from_previous")))
    except (ValueError, KeyError, TypeError) as error:
        raise TranscriptionError("文字起こしの答えを読めません（空か、途中で切れています）") from error


class PageTranscriber(VlmSceneAnnotator):
    """Vertex AI の画像を見るモデルで、ページを文字に起こす。"""

    def __init__(self, model_id: str | None = None) -> None:
        """文字起こしの器を作る。

        Args:
            model_id: 使うモデル。
        """
        super().__init__(model_id)
        self._client_lock = threading.Lock()

    def transcribe_page(self, image: Image.Image, model: str | None = None) -> PageText:
        """1ページを文字に起こす。複数のスレッドから呼んでよい。

        Args:
            image: ページ画像（見開きは分けておく）。
            model: この呼び出しだけ使うモデル（作品ごとの指定）。省略時は既定。

        Returns:
            1ページの文字起こし。

        Raises:
            TranscriptionError: 答えが空か、途中で切れた場合。
        """
        with self._client_lock:
            if self._client is None:
                self._client = create_client()
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        request = SceneRequest(
            contents=(buffer.getvalue(), "このページを文字に起こしてください。"),
            schema=_SCHEMA,
            system_prompt=TRANSCRIBE_SYSTEM_PROMPT,
            temperature=0,
        )
        response = self._generate_with_retry(request, model_id=model, endpoint="novel-transcribe")
        try:
            return parse_page_text(response.text)
        except TranscriptionError as error:
            # 既存の著作物に近い文は、モデルの側で止められることがある（RECITATION）
            raise TranscriptionError(f"{error}。終わった理由: {_finish_reason(response)}") from error


def _finish_reason(response: object) -> str:
    """回答が終わった理由（STOP・MAX_TOKENS・RECITATION など）。"""
    candidates = getattr(response, "candidates", None) or []
    reason = getattr(candidates[0], "finish_reason", None) if candidates else None
    return str(getattr(reason, "name", None) or reason or "不明")


def pages_to_aozora(pages: Sequence[PageText], title: str) -> str:
    """ページごとの文字起こしを、青空文庫の形の1つの文字列にする。

    Args:
        pages: 読む順のページ。
        title: 題名（1行目に置く）。著者は画像から決めず、空にする。

    Returns:
        parse_aozora で読める文字列。
    """
    lines: list[str] = []
    last_kind = ""
    for page in pages:
        for index, block in enumerate(page.blocks):
            text = _one_line(block.text)
            if block.kind == BREAK:
                lines.append("")
            elif not text or not text.strip("-"):
                continue  # 破線だけの行は、青空文庫の凡例の区切りと読まれてしまう
            elif block.kind == HEADING:
                lines.append(f"［＃大見出し］{text}［＃大見出し終わり］")
            elif (
                index == 0 and page.continues and last_kind == BODY
                and _can_continue(lines[-1], text)
            ):
                lines[-1] += text
            else:
                lines.append(text)
            last_kind = block.kind
    return "\n".join([" ".join(title.split()), "", *lines])


def _can_continue(previous: str, text: str) -> bool:
    """ページの頭の文が、前のページの段落の続きでありうるか。

    モデルは、続きでないページにも「続き」と答えることが多い（2026-12-25 の測定では
    2 ページ目以降のすべて）。会話のかぎ括弧で、続きでないと分かるものを除く。
    """
    dialogue_ended = previous.startswith("「") and previous.endswith("」")
    return not dialogue_ended and not text.startswith("「")


# ｜ の前にも付く字を書いた形（「駄賃｜駄賃《だちん》」）。2026-12-25 の測定で 19 か所
_RUBY_BASE_TWICE = re.compile(r"([^｜《》\s]{1,20})｜\1《")


def _one_line(text: str) -> str:
    """改行を除き、青空文庫の注記と読まれる記号を外し、二重に書いたルビの付く字を1つにする。"""
    line = "".join(text.splitlines()).replace("［＃", "［").strip()
    return _RUBY_BASE_TWICE.sub(r"｜\1《", line)


def transcribe_document(
    images: Sequence[Image.Image],
    title: str,
    transcriber: PageTranscriber,
    names: Sequence[str] = (),
    model: str | None = None,
) -> NovelDocument:
    """ページ画像を文字に起こし、章と段落に分ける。

    Args:
        images: load_page_images で読んだ、読む順のページ画像。
        title: 題名（ファイル名から付ける）。
        transcriber: 文字起こしの器。
        names: 登場人物の名簿。名前と似た字が1字違う表記を名前に寄せる（names.py）。
        model: 全ページに使うモデル（作品ごとの指定）。省略時は既定。

    Returns:
        取り込んだ作品（TXT を取り込んだときと同じ形）。

    Raises:
        TranscriptionError: 起こせないページがあった場合。
    """
    def work(item: tuple[int, Image.Image]) -> PageText:
        number, image = item
        try:
            return transcriber.transcribe_page(image, model=model)
        except TranscriptionError as error:
            raise TranscriptionError(f"{number} 枚目のページ: {error}") from error

    pool = ThreadPoolExecutor(max_workers=PARALLEL_CALLS)
    try:
        pages = list(pool.map(work, enumerate(images, start=1)))
    finally:
        # 失敗したら、まだ送っていないページは送らない（費用を増やさない）
        pool.shutdown(cancel_futures=True)
    heading, _, body = pages_to_aozora(pages, title).partition("\n")
    body = apply_fixes(body, name_fixes(body, names))  # 題名（ファイル名から付けた）は変えない
    return parse_aozora(heading + "\n" + body)
