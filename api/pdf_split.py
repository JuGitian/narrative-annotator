"""PDF → ページ画像の分解。

pypdfium2（BSD-3-Clause / Apache-2.0）を使う。
PyMuPDF は AGPL のため使用禁止（CLAUDE.md）。
"""

from collections.abc import Iterator, Sequence
from dataclasses import dataclass

import pypdfium2 as pdfium
from PIL import Image

# pt は 1/72 インチ。dpi / 72 がレンダリング倍率になる
_POINTS_PER_INCH = 72


@dataclass(frozen=True)
class PageImage:
    """レンダリング済みの1ページ。

    PDF の1ページが1枚の画像になる。PDF 側が見開きで保存されている
    場合は、その見開きが1ページとして扱われる。

    Attributes:
        page_number: ページ番号（1始まり）。
        image: レンダリング結果の PIL 画像。
        width: 画像の幅 px。
        height: 画像の高さ px。
    """

    page_number: int
    image: Image.Image
    width: int
    height: int


def render_pdf_pages(
    pdf_bytes: bytes,
    dpi: int = 300,
    page_range: tuple[int, int] | None = None,
    target_long_edge: int | None = None,
    pages: Sequence[int] | None = None,
) -> Iterator[PageImage]:
    """PDF の各ページを画像にレンダリングする。

    Args:
        pdf_bytes: PDF のバイト列。
        dpi: レンダリング解像度。既定 300（検出精度と速度のバランス）。
        page_range: (開始, 終了) ページ番号。両端含む・1始まり。
            None なら全ページ。終端がページ数を超える分は無視する。
        target_long_edge: 指定時は dpi を無視し、ページ長辺がこのピクセル数に
            なるよう倍率をページごとに決める。ページサイズ(pt)がまちまちな
            大判 PDF で画像が過大になるのを防ぐ。
        pages: 描画するページ番号を明示する。離れた数ページだけが必要な
            ときに page_range を使うと、その間の全ページを描いてしまう
            （応答とメモリの上限を超える原因になった）。指定時は
            page_range を無視し、昇順・重複なしで、存在するページだけを返す。

    Yields:
        ページ番号順の PageImage。

    Raises:
        ValueError: dpi または target_long_edge が0以下、page_range が不正、
            または PDF が壊れている場合。
    """
    if dpi <= 0:
        raise ValueError(f"dpi must be positive, got {dpi}")
    if target_long_edge is not None and target_long_edge <= 0:
        raise ValueError(f"target_long_edge must be positive, got {target_long_edge}")
    if page_range is not None:
        start, end = page_range
        if start < 1 or end < start:
            raise ValueError(f"invalid page_range: {page_range}")
    if pages is not None and any(int(number) < 1 for number in pages):
        raise ValueError(f"pages must be 1-based positive numbers: {list(pages)}")

    try:
        pdf = pdfium.PdfDocument(pdf_bytes)
    except pdfium.PdfiumError as error:
        raise ValueError(f"failed to open PDF: {error}") from error

    try:
        total_pages = len(pdf)
        first, last = (1, total_pages) if page_range is None else page_range
        last = min(last, total_pages)

        def render_one(number: int) -> PageImage:
            page = pdf[number - 1]
            if target_long_edge is not None:
                page_width_pt, page_height_pt = page.get_size()
                scale = target_long_edge / max(page_width_pt, page_height_pt)
            else:
                scale = dpi / _POINTS_PER_INCH
            image = page.render(scale=scale).to_pil()
            return PageImage(
                page_number=number,
                image=image,
                width=image.width,
                height=image.height,
            )

        if pages is not None:
            wanted = sorted({int(number) for number in pages})
            for page_number in wanted:
                if page_number <= total_pages:
                    yield render_one(page_number)
            return

        for page_number in range(first, last + 1):
            yield render_one(page_number)
    finally:
        pdf.close()
