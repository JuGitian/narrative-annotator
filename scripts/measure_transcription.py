"""小説の文字起こしの誤り率（CER）を測る（docs/NOVEL_DESIGN.md §4・§6 区切り2）。

青空文庫の TXT を縦書き・ルビつき・見開きの画像に組み、本番と同じ処理で文字に起こして、
元の文と比べる。--run を付けなければ API は呼ばず、画像と費用の見積もりだけを出す。

起こした結果はページごとに --out に保存し、同じ条件でやり直すときは呼び直さない。
作品の本文・画像・フォントはリポジトリに入れない（data/ と out/ は git の対象外）。
フォントは、ライセンスの明らかなもの（OFL の Noto Serif JP など）を --font で渡す。

--form で、本番の読み込みに渡す形を選ぶ。どの形も、ページの分け方と正解の文は同じになる。
- image: 見開きの画像（既定）
- pdf-scan: 画像だけの PDF（スキャンした PDF に近い）
- pdf-vertical: 縦書きの文字の層のある PDF（Chrome で印刷する）

使い方:
    python3 scripts/measure_transcription.py \\
        --text data/novel/melos.txt --font data/fonts/NotoSerifJP.ttf --out out/melos
    # 見積もりを確かめてから（VERTEX_PROJECT が要る）
    python3 scripts/measure_transcription.py ...（同じ引数） --run --max-yen 20
    # 保存した結果だけで採点し直す（API を呼ばない）
    python3 scripts/measure_transcription.py \\
        --text data/novel/melos.txt --out out/melos-rescore --pages out/melos/pages-xxxx
    # 画像の行の間隔から空行を補って採点する（API を呼ばない。pages-xxxx と同じ場所の画像か PDF を読む）
    python3 scripts/measure_transcription.py ...（採点し直すときと同じ引数） --detect-blank-lines
"""

import argparse
import bisect
import difflib
import hashlib
import html
import io
import json
from datetime import datetime, timezone
import logging
import subprocess
import sys
import tempfile
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from itertools import accumulate
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pypdfium2 as pdfium  # noqa: E402
from PIL import Image, ImageFont  # noqa: E402

from api.annotator.models import model_for_purpose  # noqa: E402
from api.annotator.usage import logger as usage_logger  # noqa: E402
from api.annotator.vertex import estimate_cost_usd  # noqa: E402
from api.novel.aozora import NovelDocument, Paragraph, parse_aozora  # noqa: E402
from api.novel.ingest import ingest_bytes  # noqa: E402
from api.novel.pdf_text import pdf_text_to_aozora  # noqa: E402
from api.novel.transcribe import (  # noqa: E402
    PARALLEL_CALLS,
    TRANSCRIBE_SYSTEM_PROMPT,
    PageText,
    PageTranscriber,
    insert_blank_lines,
    load_page_images,
    pages_to_aozora,
    parse_page_text,
)
from scripts.novel_cer import character_error_rate, normalize, ruby_match  # noqa: E402
from scripts.vertical_typeset import (  # noqa: E402
    FontLoader,
    Line,
    draw_page,
    join_spread,
    layout_pages,
)

# 画像 1 枚の既定のトークン数（Gemini 3 系。Vertex AI の Gemini 3 の説明、2026-12-25 に確認）
IMAGE_TOKENS = 1120
# 指示の文と出力の型。1 字 1 トークンとして多めに数える
INPUT_TOKENS_PER_PAGE = IMAGE_TOKENS + len(TRANSCRIBE_SYSTEM_PROMPT) + 150
# 本文のほかに付く JSON の記号とルビ。本文は 1 字 1 トークンとして多めに数える
OUTPUT_OVERHEAD_PER_PAGE = 150
# 為替は多めに見積もる
DEFAULT_YEN_PER_USD = 160.0
MAX_DIFFERENCES = 30

# 本番の読み込みに渡す形
FORM_IMAGE = "image"
FORM_PDF_SCAN = "pdf-scan"
FORM_PDF_VERTICAL = "pdf-vertical"
FORMS = (FORM_IMAGE, FORM_PDF_SCAN, FORM_PDF_VERTICAL)
# PDF を 1 回に読むページ数（見開き）。GAS の PDF_PAGES_PER_CALL と同じ
PDF_SHEETS_PER_CALL = 8
# PDF にするときの本文の字の大きさ（pt）。文庫の本文に近い
PDF_CHAR_POINTS = 9.0
DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
CHROME_TIMEOUT_SECONDS = 180
# 報告で、段落の切れ目の場所を示す字数
BREAK_EXCERPT_CHARS = 12


@dataclass(frozen=True)
class Layout:
    """組み方。既定は文庫に近い 1 ページ 40 字 × 16 行。"""

    chars_per_line: int = 40
    lines_per_page: int = 16
    size: int = 40


@dataclass(frozen=True)
class Sample:
    """測定の材料。

    Attributes:
        paragraphs: 正解の段落。
        truths: ページごとの正解の文。
        sheets: 組んだ画像（見開き。余った最後のページは1ページのまま）。
        images: 本番の処理で分けたページ画像（truths と同じ順）。
        pdf: PDF の形で測るときの PDF。
    """

    paragraphs: list[Paragraph]
    truths: list[str]
    sheets: list[Image.Image]
    images: list[Image.Image]
    pdf: bytes | None = None


# 組んだページから、文字の層のある PDF を作る関数
PagePrinter = Callable[[Sequence[Sequence[Line]], Layout], bytes]


@dataclass(frozen=True)
class Breaks:
    """段落の切れ目の一致。作品の頭は切れ目に数えない。

    Attributes:
        matched: 位置の合った切れ目の数。
        expected: 正解の切れ目の数。
        actual: 起こした文の切れ目の数。
        missing: 落とした切れ目の（ページ, 続く文の頭）。
        extra: 余分な切れ目の（ページ, 続く文の頭）。
    """

    matched: int
    expected: int
    actual: int
    missing: list[tuple[int, str]]
    extra: list[tuple[int, str]]


@dataclass(frozen=True)
class Estimate:
    """費用の見積もり。"""

    input_tokens: int
    output_tokens: int
    yen: float


@dataclass(frozen=True)
class Score:
    """測定の結果。CER は起こせたページだけで計算し、起こせないページは別に示す。

    Attributes:
        cer: 全体の文字誤り率。
        page_cers: ページごとの CER（起こせないページは None）。
        missing_pages: 起こせなかったページ（1 から）。
        ruby: 付く字と読みの組の（一致した数, 正解の数, 起こした数）。
        ruby_bases: 読みを問わず、付く字が一致した数。
        paragraphs: （正解の段落数, 起こした段落数）。
        breaks: 段落の切れ目の一致。
        differences: （ページ, 正解, 起こした字）の違い。
        blank_lines: 空行（シーンの区切りの候補）の（一致した数, 正解の数, 起こした数）。
            空行の後の段落の書き出しで突き合わせる。
    """

    cer: float
    page_cers: list[float | None]
    missing_pages: list[int]
    ruby: tuple[int, int, int]
    ruby_bases: int
    paragraphs: tuple[int, int]
    breaks: Breaks
    differences: list[tuple[int, str, str]]
    blank_lines: tuple[int, int, int] = (0, 0, 0)


class UsageMeter(logging.Handler):
    """使用量のログ（api/annotator/usage.py）から、実績を足し上げる。"""

    def __init__(self) -> None:
        """0 から数え始める。"""
        super().__init__()
        self.input_tokens = self.output_tokens = 0
        self.usd = 0.0

    def emit(self, record: logging.LogRecord) -> None:
        """1回分の使用量を足す。"""
        usage = json.loads(record.getMessage())
        self.input_tokens += usage["input_tokens"]
        self.output_tokens += usage["output_tokens"] + usage["thinking_tokens"]
        self.usd += usage["cost_usd"]

    def __enter__(self) -> "UsageMeter":
        """数え始める。"""
        usage_logger.addHandler(self)
        return self

    def __exit__(self, *_: object) -> None:
        """数え終える。"""
        usage_logger.removeHandler(self)


def record_usage(
    out: Path, meter: UsageMeter, *, yen_per_usd: float, model: str, form: str, pages: int,
    at: str | None = None,
) -> dict:
    """測定 1 回の実績（費用と使用量）を、出力先の usage.jsonl に 1 行足す。

    画面に出すだけだと、出力を絞ったときに取り落とす（12/26 の PDF の形の測定で実際に起きた）。
    同じ出力先で測り直すと行が増える。合計は行を足し上げる。

    Returns:
        書いた 1 行の中身。
    """
    record = {
        "at": at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "model": model, "form": form, "pages": pages,
        "input_tokens": meter.input_tokens, "output_tokens": meter.output_tokens,
        "usd": round(meter.usd, 6), "yen": round(meter.usd * yen_per_usd, 2),
    }
    out.mkdir(parents=True, exist_ok=True)
    with (out / "usage.jsonl").open("a", encoding="utf-8") as file:
        file.write(json.dumps(record, ensure_ascii=False) + "\n")
    return record


def load_truth(data: bytes, layout: Layout) -> Sample:
    """正解の文だけを作る。画像は組まない（保存した結果を採点し直すとき）。

    Args:
        data: TXT の中身。
        layout: 組み方（保存した結果を測ったときと同じもの）。

    Returns:
        画像の無い測定の材料。
    """
    paragraphs, layouts = _layout(data, layout)
    return Sample(paragraphs, _truths(layouts), [], [])


def _layout(data: bytes, layout: Layout) -> tuple[list[Paragraph], list[list[Line]]]:
    """TXT を段落に分け、ページごとの行に組む。"""
    paragraphs = _paragraphs(ingest_bytes(data, "source.txt"))
    return paragraphs, layout_pages(paragraphs, layout.chars_per_line, layout.lines_per_page)


def _truths(layouts: Sequence[Sequence[Line]]) -> list[str]:
    """ページごとの正解の文。"""
    return ["".join(line.text for line in lines) for lines in layouts]


def build_sample(
    data: bytes, load_font: FontLoader, layout: Layout, form: str = FORM_IMAGE,
    print_pages: PagePrinter | None = None,
) -> Sample:
    """青空文庫の TXT を見開きに組み、本番の処理でページに分ける。

    Args:
        data: TXT の中身。
        load_font: 大きさからフォントを作る関数。
        layout: 組み方。
        form: 本番の読み込みに渡す形（FORMS のどれか）。
        print_pages: 文字の層のある PDF を作る関数（pdf-vertical のときに要る）。

    Returns:
        測定の材料。

    Raises:
        ValueError: 分けたページが組んだページと合わない、または PDF が
            文字起こしに回らない場合。
    """
    paragraphs, layouts = _layout(data, layout)
    sheets: list[Image.Image] = []
    pdf: bytes | None = None
    if form == FORM_PDF_VERTICAL:
        if print_pages is None:
            raise ValueError("縦書きの PDF を作る関数がありません")
        pdf = print_pages(layouts, layout)
    else:
        sheets = _draw_sheets(layouts, load_font, layout)
        if form == FORM_PDF_SCAN:
            pdf = _scan_pdf(sheets, layout)

    if pdf is None:
        images = [image for sheet in sheets for image in load_page_images(_png(sheet), "sheet.png")]
    else:
        require_transcription(pdf)
        images = _load_pdf(pdf, sheet_count=(len(layouts) + 1) // 2)
    if len(images) != len(layouts):
        raise ValueError(
            f"分けたページ（{len(images)}）が、組んだページ（{len(layouts)}）と合いません"
            "（組み方が縦長すぎるか横長すぎます）"
        )
    return Sample(paragraphs, _truths(layouts), sheets, images, pdf)


def _draw_sheets(
    layouts: Sequence[Sequence[Line]], load_font: FontLoader, layout: Layout
) -> list[Image.Image]:
    """ページを描き、見開きにする。余った最後のページは1ページのまま。"""
    drawn = [
        draw_page(lines, load_font, layout.size, layout.chars_per_line, layout.lines_per_page)
        for lines in layouts
    ]
    return [
        join_spread(*drawn[i:i + 2]) if i + 1 < len(drawn) else drawn[i]
        for i in range(0, len(drawn), 2)
    ]


def _scan_pdf(sheets: Sequence[Image.Image], layout: Layout) -> bytes:
    """見開きの画像だけの PDF にする。Pillow は画像を JPEG で入れる（スキャンした PDF と同じ）。"""
    buffer = io.BytesIO()
    sheets[0].save(
        buffer, format="PDF", save_all=True, append_images=list(sheets[1:]),
        resolution=layout.size * 72 / PDF_CHAR_POINTS,
    )
    return buffer.getvalue()


def require_transcription(pdf: bytes) -> None:
    """本番の読み込みで、文字の層ではなく画像の文字起こしに回る PDF か確かめる。

    Raises:
        ValueError: 文字の層で読めてしまう場合（文字起こしの測定にならない）。
    """
    if pdf_text_to_aozora(pdf, "") is not None:
        raise ValueError("この PDF は文字の層で読めるので、文字起こしに回りません")


def _load_pdf(pdf: bytes, sheet_count: int) -> list[Image.Image]:
    """PDF を、GAS と同じページ数ずつ本番の処理で読む。"""
    return [
        image
        for start in range(1, sheet_count + 1, PDF_SHEETS_PER_CALL)
        for image in load_page_images(pdf, "sheet.pdf", (start, start + PDF_SHEETS_PER_CALL - 1))
    ]


# 寸法は vertical_typeset.draw_page と同じ割合（1em = 本文の1字）。
# 余白 2.5・行送り 1.75・行末のぶら下げ 2 字分
_HTML_MARGIN = 2.5
_HTML_PITCH = 1.75
_HTML_HANGING = 2


def vertical_html(
    pages: Sequence[Sequence[Line]], layout: Layout, font_url: str, weight: float | None = None
) -> str:
    """縦書きの見開きを並べた、印刷用の HTML を作る。

    行の折り返しとページの分け目は組んだとおりに固定し、正解の文と合わせる。

    Args:
        pages: 組んだページごとの行。
        layout: 組み方。
        font_url: フォントのファイルの URL。
        weight: 可変フォントの太さ。太さを選べないフォントなら None。

    Returns:
        HTML。
    """
    width = _HTML_MARGIN * 2 + _HTML_PITCH * layout.lines_per_page
    height = _HTML_MARGIN * 2 + layout.chars_per_line + _HTML_HANGING
    points = PDF_CHAR_POINTS
    variation = "" if weight is None else f' font-variation-settings: "wght" {weight:g};'
    sheets = []
    for index in range(0, len(pages), 2):
        pair = pages[index:index + 2]
        kind = "spread" if len(pair) == 2 else "single"
        body = "".join(
            f'<div class="page" style="right:{side * width}em">{_html_lines(lines)}</div>'
            for side, lines in enumerate(pair)
        )
        sheets.append(f'<div class="sheet {kind}">{body}</div>')
    return f"""<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><style>
@font-face {{ font-family: "honbun"; src: url("{font_url}"); }}
@page spread {{ size: {width * 2 * points}pt {height * points}pt; margin: 0; }}
@page single {{ size: {width * points}pt {height * points}pt; margin: 0; }}
html, body {{ margin: 0; font: {points}pt "honbun";{variation} }}
.sheet {{ position: relative; height: {height}em; overflow: hidden; break-inside: avoid; }}
.spread {{ page: spread; width: {width * 2}em; }}
.single {{ page: single; width: {width}em; }}
.page {{ position: absolute; top: 0; width: {width}em; height: {height}em; }}
.line {{ position: absolute; top: {_HTML_MARGIN}em; writing-mode: vertical-rl;
  white-space: pre; line-height: {_HTML_PITCH}; }}
rt {{ font-size: 0.5em; line-height: 1; }}
</style></head><body>
{"".join(sheets)}
</body></html>
"""


def _html_lines(lines: Sequence[Line]) -> str:
    """1ページの行を、右から左へ置く。"""
    return "".join(
        f'<div class="line" style="right:{_HTML_MARGIN + _HTML_PITCH * index}em">{_html_text(line)}</div>'
        for index, line in enumerate(lines) if line.text
    )


def _html_text(line: Line) -> str:
    """1行の文字列に、ルビの印を付ける。"""
    out, position = [], 0
    for start, end, reading in line.rubies:
        base = html.escape(line.text[start:end])
        out += [html.escape(line.text[position:start]),
                f"<ruby>{base}<rt>{html.escape(reading)}</rt></ruby>"]
        position = end
    return "".join([*out, html.escape(line.text[position:])])


def default_weight(font: ImageFont.FreeTypeFont) -> float | None:
    """可変フォントの既定の太さ。画像の形（Pillow）は、この太さで描かれる。

    Args:
        font: フォント。

    Returns:
        太さ。太さを選べないフォントなら None。
    """
    try:
        axes = font.get_variation_axes()
    except OSError:  # 可変フォントでない
        return None
    return next((axis["default"] for axis in axes if axis["name"] in (b"Weight", "Weight")), None)


def chrome_printer(chrome: str, font: str) -> PagePrinter:
    """Chrome（headless）で、縦書きの文字の層のある PDF を印刷する関数を返す。

    Args:
        chrome: Chrome の実行ファイル。
        font: フォントのファイル。

    Returns:
        組んだページから PDF を作る関数。印刷できなければ RuntimeError を投げる。
    """
    def print_pages(pages: Sequence[Sequence[Line]], layout: Layout) -> bytes:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
            source, printed = Path(directory) / "pages.html", Path(directory) / "pages.pdf"
            weight = default_weight(ImageFont.truetype(font, layout.size))
            text = vertical_html(pages, layout, Path(font).resolve().as_uri(), weight)
            source.write_text(text, encoding="utf-8")
            try:
                done = subprocess.run(
                    [chrome, "--headless=new", "--disable-gpu", "--no-pdf-header-footer",
                     f"--user-data-dir={directory}/profile", f"--print-to-pdf={printed}",
                     source.as_uri()],
                    capture_output=True, text=True, timeout=CHROME_TIMEOUT_SECONDS, check=False,
                )
            except (OSError, subprocess.TimeoutExpired) as error:
                raise RuntimeError(f"Chrome で印刷できません: {error}") from error
            if done.returncode != 0 or not printed.exists():
                raise RuntimeError(f"Chrome で印刷できません: {done.stderr[-500:]}")
            return printed.read_bytes()

    return print_pages


def _paragraphs(doc: NovelDocument) -> list[Paragraph]:
    """全部の章の段落を並べる。"""
    return [paragraph for chapter in doc.chapters for paragraph in chapter.paragraphs]


def _png(image: Image.Image) -> bytes:
    """PNG のバイト列にする。"""
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def estimate(model: str, pages: int, chars: int, yen_per_usd: float) -> Estimate:
    """費用を多めに見積もる。モデルが考える分（思考のトークン）は含まない。

    Args:
        model: モデル ID。
        pages: 送るページ数。
        chars: 本文の字数。
        yen_per_usd: 為替。

    Returns:
        トークン数と円。
    """
    input_tokens = pages * INPUT_TOKENS_PER_PAGE
    output_tokens = chars + pages * OUTPUT_OVERHEAD_PER_PAGE
    usd = estimate_cost_usd(model, input_tokens, output_tokens)
    return Estimate(input_tokens, output_tokens, usd * yen_per_usd)


def transcribe_pages(
    images: Sequence[Image.Image],
    transcriber: PageTranscriber,
    cache_dir: Path,
    over_budget: Callable[[], bool],
    parallel: int = PARALLEL_CALLS,
) -> list[PageText | None]:
    """ページを文字に起こす。保存した結果があるページは呼ばない。

    Args:
        images: ページ画像。
        transcriber: 文字起こしの器。
        cache_dir: ページごとの結果の置き場所。
        over_budget: 費用の上限に達したか。達したら、まだ送っていないページは送らない。
        parallel: 同時に送る数。

    Returns:
        ページごとの結果。起こせないページは None。
    """
    cache_dir.mkdir(parents=True, exist_ok=True)

    def work(item: tuple[int, Image.Image]) -> PageText | None:
        number, image = item
        saved = cache_dir / f"{number:03d}.json"
        if saved.exists():
            return parse_page_text(saved.read_text(encoding="utf-8"))
        if over_budget():
            print(f"{number} ページ: 費用の上限に達したので送りません", file=sys.stderr)
            return None
        try:
            page = transcriber.transcribe_page(image)
        except Exception as error:  # noqa: BLE001  1ページの失敗で、払った分の結果を捨てない
            print(f"{number} ページ: 起こせません: {error}", file=sys.stderr)
            return None
        answer = {
            "continues_from_previous": page.continues,
            "blocks": [asdict(block) for block in page.blocks],
        }
        saved.write_text(json.dumps(answer, ensure_ascii=False, indent=1), encoding="utf-8")
        return page

    with ThreadPoolExecutor(max_workers=parallel) as pool:
        return list(pool.map(work, enumerate(images, start=1)))


def load_saved_pages(directory: Path, page_count: int) -> list[PageText | None]:
    """保存した結果（transcribe_pages の cache_dir）を読む。API は呼ばない。

    Args:
        directory: ページごとの結果の置き場所。
        page_count: 正解のページ数。

    Returns:
        ページごとの結果。保存の無いページは None。

    Raises:
        ValueError: 結果が無い、または正解に無いページの結果がある場合。
    """
    saved = {int(path.stem): path for path in directory.glob("*.json") if path.stem.isdigit()}
    if not saved:
        raise ValueError(f"保存した結果がありません: {directory}")
    if max(saved) > page_count:
        raise ValueError(f"保存した結果（{max(saved)} ページ目まで）が、正解（{page_count} ページ）と合いません")
    return [
        parse_page_text(saved[number].read_text(encoding="utf-8")) if number in saved else None
        for number in range(1, page_count + 1)
    ]


def load_saved_calls(directory: Path) -> list[list[Image.Image]]:
    """測ったときに保存した PDF か見開きの画像を、本番の1回の呼び出しごとに読む。

    本番は、画像を1枚ずつ、PDF を PDF_SHEETS_PER_CALL ページずつ送る。ページの端の空行は
    同じ呼び出しの中のページと比べて見つけるので、測定でも同じ単位に分ける。

    Args:
        directory: 測ったときの出力先。

    Returns:
        呼び出しごとのページ画像。

    Raises:
        ValueError: 画像も PDF も無い場合。
    """
    pdfs = [path for form in FORMS if (path := directory / f"{form}.pdf").exists()]
    if pdfs:
        data = pdfs[0].read_bytes()
        count = len(pdfium.PdfDocument(data))
        return [
            load_page_images(data, "sheet.pdf", (start, min(start + PDF_SHEETS_PER_CALL - 1, count)))
            for start in range(1, count + 1, PDF_SHEETS_PER_CALL)
        ]
    sheets = sorted(directory.glob("sheet_*.png"))
    if not sheets:
        raise ValueError(f"保存した画像がありません: {directory}")
    return [load_page_images(sheet.read_bytes(), sheet.name) for sheet in sheets]


def add_blank_lines(
    pages: Sequence[PageText | None], calls: Sequence[Sequence[Image.Image]]
) -> list[PageText | None]:
    """本番の後処理（insert_blank_lines）を、呼び出しごとに通す。

    Args:
        pages: ページごとの結果。
        calls: 呼び出しごとのページ画像。

    Returns:
        空行を足した結果。起こせないページは None のまま。

    Raises:
        ValueError: 画像と結果のページ数が合わない場合。
    """
    count = sum(map(len, calls))
    if count != len(pages):
        raise ValueError(f"保存した画像（{count} ページ）が、正解（{len(pages)} ページ）と合いません")
    result: list[PageText | None] = []
    for images in calls:
        part = pages[len(result):len(result) + len(images)]
        added = insert_blank_lines([page or PageText(()) for page in part], images)
        result += [None if page is None else new for page, new in zip(part, added)]
    return result


def _plain_text(page: PageText) -> str:
    """1ページの本文（ルビを外す）。見出しと読まれた行も、誤りとして数えるため含める。"""
    doc = parse_aozora(pages_to_aozora([page], ""))
    return "".join(
        chapter.title + "".join(paragraph.text for paragraph in chapter.paragraphs)
        for chapter in doc.chapters
    )


def score(sample: Sample, pages: Sequence[PageText | None]) -> Score:
    """起こした文を正解と比べる。

    Args:
        sample: 測定の材料。
        pages: ページごとの結果。

    Returns:
        測定の結果。

    Raises:
        ValueError: 1ページも起こせていない場合。
    """
    truths, founds = [], []
    page_cers: list[float | None] = []
    differences: list[tuple[int, str, str]] = []
    for number, (truth, page) in enumerate(zip(sample.truths, pages, strict=True), start=1):
        if page is None:
            page_cers.append(None)
            continue
        found = _plain_text(page)
        truths.append(truth)
        founds.append(found)
        page_cers.append(character_error_rate(truth, found))
        a, b = normalize(truth), normalize(found)
        matcher = difflib.SequenceMatcher(None, a, b, autojunk=False)
        differences += [
            (number, a[i1:i2], b[j1:j2])
            for tag, i1, i2, j1, j2 in matcher.get_opcodes() if tag != "equal"
        ]
    document = parse_aozora(pages_to_aozora([p for p in pages if p], ""))
    transcribed = _paragraphs(document)
    expected_ruby, actual_ruby = _ruby_pairs(sample.paragraphs), _ruby_pairs(transcribed)
    return Score(
        cer=character_error_rate("".join(truths), "".join(founds)),
        page_cers=page_cers,
        missing_pages=[n for n, page in enumerate(pages, start=1) if page is None],
        ruby=ruby_match(expected_ruby, actual_ruby),
        ruby_bases=ruby_match([(base, "") for base, _ in expected_ruby],
                              [(base, "") for base, _ in actual_ruby])[0],
        paragraphs=(len(sample.paragraphs), len(transcribed)),
        breaks=_match_breaks(sample, pages, document),
        differences=differences,
        blank_lines=_match_blank_lines(sample.paragraphs, transcribed),
    )


BLANK_LINE_KEY_CHARS = 6


def _match_blank_lines(
    expected: Sequence[Paragraph], actual: Sequence[Paragraph]
) -> tuple[int, int, int]:
    """空行の後の段落を、書き出しの数字で突き合わせる（一致した数, 正解の数, 起こした数）。"""
    def keys(paragraphs: Sequence[Paragraph]) -> list[str]:
        return [normalize(p.text)[:BLANK_LINE_KEY_CHARS] for p in paragraphs if p.break_before]

    truth, found = keys(expected), keys(actual)
    remaining = list(truth)
    matched = 0
    for key in found:
        if key in remaining:
            remaining.remove(key)
            matched += 1
    return matched, len(truth), len(found)


def _match_breaks(
    sample: Sample, pages: Sequence[PageText | None], document: NovelDocument
) -> Breaks:
    """段落の切れ目を、文字の並びを対応づけて比べる。

    字の誤りがあると位置（字数）がずれるので、正解と起こした文の差分をとり、正解の切れ目が
    起こした文のどこに当たるかを決める。違いのある所に接する切れ目は、その範囲の中なら一致とする。
    """
    # 正解: 起こせたページの文だけをつなげ、切れ目をその中の位置に直す
    lengths = [len(normalize(truth)) for truth in sample.truths]
    page_starts = [0, *accumulate(lengths)]
    kept = [index for index, page in enumerate(pages) if page is not None]
    kept_starts = dict(zip(kept, [0, *accumulate(lengths[index] for index in kept)]))
    truth = "".join(normalize(sample.truths[index]) for index in kept)
    expected = []
    for start in _starts([normalize(paragraph.text) for paragraph in sample.paragraphs]):
        page = bisect.bisect_right(page_starts, start) - 1
        if page in kept_starts:
            expected.append(kept_starts[page] + start - page_starts[page])
    expected = [start for start in expected if start > 0]

    # 起こした文: 見出しと読まれた行も、CER と同じく本文に含める
    units = [
        normalize(text)
        for chapter in document.chapters
        for text in (chapter.title, *(paragraph.text for paragraph in chapter.paragraphs))
    ]
    found, actual = "".join(units), _starts(units)

    opcodes = difflib.SequenceMatcher(None, truth, found, autojunk=False).get_opcodes()
    rest = list(actual)
    missing: list[int] = []
    for start in expected:
        low, high = _counterpart(start, opcodes)
        hit = next((position for position in rest if low <= position <= high), None)
        if hit is None:
            missing.append(start)
        else:
            rest.remove(hit)

    def page_of(position: int) -> int:
        """つなげた正解の中の位置から、ページ（1 から）を返す。"""
        starts = [kept_starts[index] for index in kept]
        return kept[bisect.bisect_right(starts, position) - 1] + 1

    swapped = [(tag, j1, j2, i1, i2) for tag, i1, i2, j1, j2 in opcodes]
    return Breaks(
        matched=len(expected) - len(missing),
        expected=len(expected),
        actual=len(actual),
        missing=[(page_of(p), truth[p:p + BREAK_EXCERPT_CHARS]) for p in missing],
        extra=[(page_of(_counterpart(p, swapped)[1]), found[p:p + BREAK_EXCERPT_CHARS]) for p in rest],
    )


def _starts(texts: Sequence[str]) -> list[int]:
    """つなげた文の中での、まとまりの始まりの位置。頭（0）と空のまとまりは除く。"""
    total = sum(map(len, texts))
    return sorted({start for start in accumulate(map(len, texts)) if 0 < start < total})


def _counterpart(
    position: int, opcodes: Sequence[tuple[str, int, int, int, int]]
) -> tuple[int, int]:
    """差分の片方の位置が、もう片方のどの範囲に当たるか。"""
    lows, highs = [], []
    for tag, i1, i2, j1, j2 in opcodes:
        if i1 <= position <= i2:
            exact = j1 + position - i1
            lows.append(exact if tag == "equal" else j1)
            highs.append(exact if tag == "equal" else j2)
    return min(lows), max(highs)


def _ruby_pairs(paragraphs: Sequence[Paragraph]) -> list[tuple[str, str]]:
    """ルビの（付く文字, 読み）の組。"""
    return [(ruby.base, ruby.reading) for paragraph in paragraphs for ruby in paragraph.rubies]


def format_score(result: Score) -> str:
    """結果を文にする。"""
    matched, expected, actual = result.ruby
    breaks = result.breaks
    cers = " ".join("—" if cer is None else f"{cer:.2%}" for cer in result.page_cers)
    lines = [
        f"文字誤り率（CER）: {result.cer:.3%}（起こせた {len(result.page_cers) - len(result.missing_pages)}"
        f" / {len(result.page_cers)} ページ。空白を除き、見た目が同じ記号をそろえて比較）",
        f"起こせなかったページ: {result.missing_pages or 'なし'}",
        f"ルビ: 正解 {expected} / 起こした数 {actual} / 一致 {matched}（付く字だけの一致 {result.ruby_bases}）",
        f"段落: 正解 {result.paragraphs[0]} / 起こした数 {result.paragraphs[1]}",
        f"段落の切れ目: 正解 {breaks.expected} / 起こした数 {breaks.actual} / 一致 {breaks.matched}",
        *(f"  落とした切れ目 {n}: {text}" for n, text in breaks.missing),
        *(f"  余分な切れ目 {n}: {text}" for n, text in breaks.extra),
        f"空行（シーンの区切りの候補）: 正解 {result.blank_lines[1]} / 起こした数 {result.blank_lines[2]}"
        f" / 一致 {result.blank_lines[0]}",
        f"ページごとの CER: {cers}",
        f"違い（先頭の {MAX_DIFFERENCES} 件。ページ: 正解 → 起こした字）:",
    ]
    lines += [f"  {n}: {a or '（無し）'} → {b or '（無し）'}"
              for n, a, b in result.differences[:MAX_DIFFERENCES]]
    lines.append("※ 組んだ画像での値。かすれ・傾きのある実際のスキャンでは、これより悪くなる")
    return "\n".join(lines)


def font_loader(path: str) -> FontLoader:
    """フォントのファイルから、大きさを受け取ってフォントを作る関数を返す。"""
    return lambda size: ImageFont.truetype(path, size)


def _cache_key(model: str, images: Sequence[Image.Image]) -> str:
    """同じ条件（モデル・指示・画像）かを見分ける名前。"""
    digest = hashlib.sha256(f"{model}\n{TRANSCRIBE_SYSTEM_PROMPT}".encode())
    for image in images:
        digest.update(image.tobytes())
    return digest.hexdigest()[:12]


def main(argv: list[str] | None = None) -> None:
    """引数を読み、見積もり（--run なら測定）をする。"""
    parser = argparse.ArgumentParser(description="小説の文字起こしの誤り率（CER）を測る")
    parser.add_argument("--text", type=Path, required=True, help="青空文庫の形の TXT（正解）")
    parser.add_argument("--font", help="フォントのファイル（OFL など）。--pages のときは要らない")
    parser.add_argument("--out", type=Path, required=True, help="画像と結果の置き場所（git の対象外に）")
    parser.add_argument("--model", default="", help="モデル。省略時は vision の既定")
    parser.add_argument("--yen-per-usd", type=float, default=DEFAULT_YEN_PER_USD)
    parser.add_argument("--run", action="store_true", help="Vertex AI を呼んで測る（費用がかかる）")
    parser.add_argument("--max-yen", type=float, default=20.0,
                        help="費用の上限。見積もりが超えたら始めず、途中で達したら残りを送らない")
    parser.add_argument("--form", choices=FORMS, default=FORM_IMAGE, help="本番の読み込みに渡す形")
    parser.add_argument("--chrome", default=DEFAULT_CHROME, help="Chrome の実行ファイル（pdf-vertical）")
    parser.add_argument("--pages", type=Path,
                        help="保存した結果（pages-xxxx）の場所。API を呼ばずに採点だけをする")
    parser.add_argument("--detect-blank-lines", action="store_true",
                        help="--pages の採点の前に、保存した画像の行の間隔から空行を補う")
    args = parser.parse_args(argv)
    if args.detect_blank_lines and not args.pages:
        parser.error("--detect-blank-lines は --pages（採点だけ）と一緒に使います")

    if args.pages:
        if args.run:
            parser.error("--pages（採点だけ）と --run は一緒に使えません")
        sample = load_truth(args.text.read_bytes(), Layout())
        try:
            pages = load_saved_pages(args.pages, len(sample.truths))
            if args.detect_blank_lines:
                pages = add_blank_lines(pages, load_saved_calls(args.pages.parent))
        except ValueError as error:
            parser.error(str(error))
        _report(score(sample, pages), args.out)
        return
    if not args.font:
        parser.error("--font が要ります")

    try:
        model = model_for_purpose("vision", args.model)
    except ValueError as error:
        parser.error(str(error))
    sample = build_sample(
        args.text.read_bytes(), font_loader(args.font), Layout(), args.form,
        chrome_printer(args.chrome, args.font),
    )
    args.out.mkdir(parents=True, exist_ok=True)
    if sample.pdf is not None:
        (args.out / f"{args.form}.pdf").write_bytes(sample.pdf)
    for number, sheet in enumerate(sample.sheets, start=1):
        sheet.save(args.out / f"sheet_{number:03d}.png")

    chars = sum(len(truth) for truth in sample.truths)
    plan = estimate(model, len(sample.images), chars, args.yen_per_usd)
    print(f"モデル: {model}\n形: {args.form}・{len(sample.images)} ページ・本文 {chars:,} 字\n"
          f"見積もり: 入力 {plan.input_tokens:,} / 出力 {plan.output_tokens:,} トークン"
          f" = 約 {plan.yen:.1f} 円（1 ドル {args.yen_per_usd:g} 円。思考の分は含まない）")
    if not args.run:
        print("API は呼んでいません。測るには --run を付けてください")
        return
    if plan.yen > args.max_yen:
        parser.error(f"見積もりが上限（{args.max_yen:g} 円）を超えるので始めません")

    with UsageMeter() as meter:
        try:
            pages = transcribe_pages(
                sample.images, PageTranscriber(model), args.out / f"pages-{_cache_key(model, sample.images)}",
                lambda: meter.usd * args.yen_per_usd >= args.max_yen,
            )
        finally:
            # 途中で止まっても、それまでの実績を残す
            record_usage(args.out, meter, yen_per_usd=args.yen_per_usd, model=model, form=args.form,
                         pages=len(sample.images))
    print(f"実績: 入力 {meter.input_tokens:,} / 出力 {meter.output_tokens:,} トークン"
          f" = 約 {meter.usd * args.yen_per_usd:.2f} 円（{args.out / 'usage.jsonl'} に記録）")
    if not any(pages):
        sys.exit("1 ページも起こせませんでした")
    _report(score(sample, pages), args.out)


def _report(result: Score, out: Path) -> None:
    """結果を画面に出し、report.txt に残す。"""
    report = format_score(result)
    out.mkdir(parents=True, exist_ok=True)
    (out / "report.txt").write_text(report + "\n", encoding="utf-8")
    print(report)


if __name__ == "__main__":
    main()
