"""PDF → ページ画像分解のテスト。

pypdfium2（BSD/Apache）を使う。PyMuPDF（AGPL）は使用禁止（CLAUDE.md）。
テスト用 PDF は pypdfium2 自身で生成する（実データはリポジトリに置けない）。
"""

import io

import pypdfium2 as pdfium
import pytest

from api.pdf_split import render_pdf_pages

# A4 縦: 595 x 842 pt（1pt = 1/72 インチ）
A4_WIDTH_PT = 595
A4_HEIGHT_PT = 842


def _make_pdf(page_sizes: list[tuple[float, float]]) -> bytes:
    """指定サイズのページを持つ PDF バイト列を生成する。

    Args:
        page_sizes: 各ページの (幅pt, 高さpt)。

    Returns:
        PDF のバイト列。
    """
    pdf = pdfium.PdfDocument.new()
    for width, height in page_sizes:
        pdf.new_page(width, height)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


class TestRenderPdfPages:
    def test_renders_all_pages_with_one_based_numbers(self) -> None:
        """全ページが1始まりのページ番号付きで返る。"""
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)] * 3)
        pages = list(render_pdf_pages(pdf_bytes, dpi=72))
        assert [p.page_number for p in pages] == [1, 2, 3]

    def test_dpi_determines_pixel_size(self) -> None:
        """dpi 72 で 1pt = 1px、dpi 144 で 2 倍になる。"""
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)])
        (page_72,) = render_pdf_pages(pdf_bytes, dpi=72)
        (page_144,) = render_pdf_pages(pdf_bytes, dpi=144)
        assert (page_72.width, page_72.height) == (A4_WIDTH_PT, A4_HEIGHT_PT)
        assert (page_144.width, page_144.height) == (A4_WIDTH_PT * 2, A4_HEIGHT_PT * 2)

    def test_image_size_matches_reported_size(self) -> None:
        """PIL 画像の実サイズと width/height が一致する。"""
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)])
        (page,) = render_pdf_pages(pdf_bytes, dpi=150)
        assert page.image.size == (page.width, page.height)

    def test_page_range_selects_subset(self) -> None:
        """page_range=(2, 3) で2〜3ページ目のみ返る（両端含む・1始まり）。"""
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)] * 4)
        pages = list(render_pdf_pages(pdf_bytes, dpi=72, page_range=(2, 3)))
        assert [p.page_number for p in pages] == [2, 3]

    def test_page_range_clipped_to_document_length(self) -> None:
        """終端がページ数を超えても存在する分だけ返す。"""
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)] * 2)
        pages = list(render_pdf_pages(pdf_bytes, dpi=72, page_range=(1, 20)))
        assert [p.page_number for p in pages] == [1, 2]

    @pytest.mark.parametrize("bad_range", [(0, 3), (3, 2), (-1, 5)])
    def test_rejects_invalid_page_range(self, bad_range: tuple) -> None:
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)])
        with pytest.raises(ValueError):
            list(render_pdf_pages(pdf_bytes, dpi=72, page_range=bad_range))

    def test_rejects_non_positive_dpi(self) -> None:
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)])
        with pytest.raises(ValueError):
            list(render_pdf_pages(pdf_bytes, dpi=0))

    def test_rejects_broken_pdf(self) -> None:
        with pytest.raises(ValueError):
            list(render_pdf_pages(b"not a pdf", dpi=72))


class TestTargetLongEdge:
    """target_long_edge 指定時の適応レンダリング。

    電書バト版のような大判 PDF（1414x2000pt）で固定 dpi だと画像が
    過大になるため、長辺のピクセル数を指定してページごとに倍率を決める。
    """

    def test_long_edge_matches_target(self) -> None:
        """縦長 A4 なら高さが target になり、縦横比が保たれる。"""
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)])
        (page,) = render_pdf_pages(pdf_bytes, target_long_edge=1000)
        assert page.height == 1000
        assert page.width == round(A4_WIDTH_PT / A4_HEIGHT_PT * 1000)

    def test_landscape_page_uses_width_as_long_edge(self) -> None:
        pdf_bytes = _make_pdf([(A4_HEIGHT_PT, A4_WIDTH_PT)])  # 横長
        (page,) = render_pdf_pages(pdf_bytes, target_long_edge=1000)
        assert page.width == 1000

    def test_target_overrides_dpi(self) -> None:
        """target_long_edge 指定時は dpi は無視される。"""
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)])
        (page,) = render_pdf_pages(pdf_bytes, dpi=300, target_long_edge=500)
        assert page.height == 500

    def test_rejects_non_positive_target(self) -> None:
        pdf_bytes = _make_pdf([(A4_WIDTH_PT, A4_HEIGHT_PT)])
        with pytest.raises(ValueError):
            list(render_pdf_pages(pdf_bytes, target_long_edge=0))
