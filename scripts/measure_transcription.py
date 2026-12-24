"""小説の文字起こしの誤り率（CER）を測る（docs/NOVEL_DESIGN.md §4・§6 区切り2）。

青空文庫の TXT を縦書き・ルビつき・見開きの画像に組み、本番と同じ処理で文字に起こして、
元の文と比べる。--run を付けなければ API は呼ばず、画像と費用の見積もりだけを出す。

起こした結果はページごとに --out に保存し、同じ条件でやり直すときは呼び直さない。
作品の本文・画像・フォントはリポジトリに入れない（data/ と out/ は git の対象外）。
フォントは、ライセンスの明らかなもの（OFL の Noto Serif JP など）を --font で渡す。

使い方:
    python3 scripts/measure_transcription.py \\
        --text data/novel/melos.txt --font data/fonts/NotoSerifJP.ttf --out out/melos
    # 見積もりを確かめてから（VERTEX_PROJECT が要る）
    python3 scripts/measure_transcription.py ...（同じ引数） --run --max-yen 20
"""

import argparse
import difflib
import hashlib
import io
import json
import logging
import sys
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from PIL import Image, ImageFont  # noqa: E402

from api.annotator.models import model_for_purpose  # noqa: E402
from api.annotator.usage import logger as usage_logger  # noqa: E402
from api.annotator.vertex import estimate_cost_usd  # noqa: E402
from api.novel.aozora import NovelDocument, Paragraph, parse_aozora  # noqa: E402
from api.novel.ingest import ingest_bytes  # noqa: E402
from api.novel.transcribe import (  # noqa: E402
    PARALLEL_CALLS,
    TRANSCRIBE_SYSTEM_PROMPT,
    PageText,
    PageTranscriber,
    load_page_images,
    pages_to_aozora,
    parse_page_text,
)
from scripts.novel_cer import character_error_rate, normalize, ruby_match  # noqa: E402
from scripts.vertical_typeset import (  # noqa: E402
    FontLoader,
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
        images: 本番の処理で sheets を分けたページ画像（truths と同じ順）。
    """

    paragraphs: list[Paragraph]
    truths: list[str]
    sheets: list[Image.Image]
    images: list[Image.Image]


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
        ruby: （一致した数, 正解の数, 起こした数）。
        paragraphs: （正解の段落数, 起こした段落数）。
        differences: （ページ, 正解, 起こした字）の違い。
    """

    cer: float
    page_cers: list[float | None]
    missing_pages: list[int]
    ruby: tuple[int, int, int]
    paragraphs: tuple[int, int]
    differences: list[tuple[int, str, str]]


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


def build_sample(data: bytes, load_font: FontLoader, layout: Layout) -> Sample:
    """青空文庫の TXT を見開きの画像に組み、本番の処理でページに分ける。

    Args:
        data: TXT の中身。
        load_font: 大きさからフォントを作る関数。
        layout: 組み方。

    Returns:
        測定の材料。
    """
    doc = ingest_bytes(data, "source.txt")
    paragraphs = _paragraphs(doc)
    layouts = layout_pages(paragraphs, layout.chars_per_line, layout.lines_per_page)
    drawn = [
        draw_page(lines, load_font, layout.size, layout.chars_per_line, layout.lines_per_page)
        for lines in layouts
    ]
    sheets = [
        join_spread(*drawn[i:i + 2]) if i + 1 < len(drawn) else drawn[i]
        for i in range(0, len(drawn), 2)
    ]
    images = [image for sheet in sheets for image in load_page_images(_png(sheet), "sheet.png")]
    if len(images) != len(layouts):
        raise ValueError("見開きの分け方が、組んだページと合いません（組み方が縦長すぎるか横長すぎます）")
    truths = ["".join(line.text for line in lines) for lines in layouts]
    return Sample(paragraphs, truths, sheets, images)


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
    transcribed = _paragraphs(parse_aozora(pages_to_aozora([p for p in pages if p], "")))
    return Score(
        cer=character_error_rate("".join(truths), "".join(founds)),
        page_cers=page_cers,
        missing_pages=[n for n, page in enumerate(pages, start=1) if page is None],
        ruby=ruby_match(_ruby_pairs(sample.paragraphs), _ruby_pairs(transcribed)),
        paragraphs=(len(sample.paragraphs), len(transcribed)),
        differences=differences,
    )


def _ruby_pairs(paragraphs: Sequence[Paragraph]) -> list[tuple[str, str]]:
    """ルビの（付く文字, 読み）の組。"""
    return [(ruby.base, ruby.reading) for paragraph in paragraphs for ruby in paragraph.rubies]


def format_score(result: Score) -> str:
    """結果を文にする。"""
    matched, expected, actual = result.ruby
    cers = " ".join("—" if cer is None else f"{cer:.2%}" for cer in result.page_cers)
    lines = [
        f"文字誤り率（CER）: {result.cer:.3%}（起こせた {len(result.page_cers) - len(result.missing_pages)}"
        f" / {len(result.page_cers)} ページ。空白を除き、見た目が同じ記号をそろえて比較）",
        f"起こせなかったページ: {result.missing_pages or 'なし'}",
        f"ルビ: 正解 {expected} / 起こした数 {actual} / 一致 {matched}",
        f"段落: 正解 {result.paragraphs[0]} / 起こした数 {result.paragraphs[1]}",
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
    parser.add_argument("--font", required=True, help="フォントのファイル（OFL など）")
    parser.add_argument("--out", type=Path, required=True, help="画像と結果の置き場所（git の対象外に）")
    parser.add_argument("--model", default="", help="モデル。省略時は vision の既定")
    parser.add_argument("--yen-per-usd", type=float, default=DEFAULT_YEN_PER_USD)
    parser.add_argument("--run", action="store_true", help="Vertex AI を呼んで測る（費用がかかる）")
    parser.add_argument("--max-yen", type=float, default=20.0,
                        help="費用の上限。見積もりが超えたら始めず、途中で達したら残りを送らない")
    args = parser.parse_args(argv)

    try:
        model = model_for_purpose("vision", args.model)
    except ValueError as error:
        parser.error(str(error))
    sample = build_sample(args.text.read_bytes(), font_loader(args.font), Layout())
    args.out.mkdir(parents=True, exist_ok=True)
    for number, sheet in enumerate(sample.sheets, start=1):
        sheet.save(args.out / f"sheet_{number:03d}.png")

    chars = sum(len(truth) for truth in sample.truths)
    plan = estimate(model, len(sample.images), chars, args.yen_per_usd)
    print(f"モデル: {model}\n画像 {len(sample.sheets)} 枚（{len(sample.images)} ページ）・本文 {chars:,} 字\n"
          f"見積もり: 入力 {plan.input_tokens:,} / 出力 {plan.output_tokens:,} トークン"
          f" = 約 {plan.yen:.1f} 円（1 ドル {args.yen_per_usd:g} 円。思考の分は含まない）")
    if not args.run:
        print("API は呼んでいません。測るには --run を付けてください")
        return
    if plan.yen > args.max_yen:
        parser.error(f"見積もりが上限（{args.max_yen:g} 円）を超えるので始めません")

    with UsageMeter() as meter:
        pages = transcribe_pages(
            sample.images, PageTranscriber(model), args.out / f"pages-{_cache_key(model, sample.images)}",
            lambda: meter.usd * args.yen_per_usd >= args.max_yen,
        )
    print(f"実績: 入力 {meter.input_tokens:,} / 出力 {meter.output_tokens:,} トークン"
          f" = 約 {meter.usd * args.yen_per_usd:.2f} 円")
    if not any(pages):
        sys.exit("1 ページも起こせませんでした")
    report = format_score(score(sample, pages))
    (args.out / "report.txt").write_text(report + "\n", encoding="utf-8")
    print(report)


if __name__ == "__main__":
    main()
