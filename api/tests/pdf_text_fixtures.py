"""テスト用の、文字の層だけの PDF を組む。

フォントは埋め込まず、ToUnicode で CID = Unicode とする（pdfium は ToUnicode で文字を読む）。
本文は各テストの架空の短文。

字の形が無いため、pdfium は1字だけのテキストを取り出さない（本物のフォントの PDF では
取り出す。2026-12-25 に Chrome で印刷した PDF で確かめた）。1字だけの行は作らないこと。
"""

from collections.abc import Sequence

# (x, y, 文字列, 字の大きさ)。座標は pt（A4、左下が原点）。大きさが None なら BODY_SIZE
Item = tuple[float, float, str, float | None]

BODY_SIZE = 10.5
LINE_PITCH = 18.0
LEFT = 72.0
TOP = 770.0

_CMAP = (
    b"/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /U def "
    b"1 begincodespacerange <0000> <FFFF> endcodespacerange "
    b"1 beginbfrange <0000> <FFFF> <0000> endbfrange endcmap "
    b"CMapName currentdict /CMap defineresource pop end end"
)


def horizontal_page(lines: Sequence[str | tuple[str, float]], top: float = TOP) -> list[Item]:
    """横書きの1ページ。行は上から LINE_PITCH ずつ下げる。(文字列, 大きさ) で字の大きさを変えられる。"""
    items: list[Item] = []
    y = top
    for line in lines:
        text, size = (line, None) if isinstance(line, str) else line
        if text:
            items.append((LEFT, y, text, size))
        y -= LINE_PITCH
    return items


def vertical_page(columns: Sequence[str]) -> list[Item]:
    """縦書きの1ページ。1字ずつ下へ置き、列は右から左へ並べる。"""
    items: list[Item] = []
    for index, column in enumerate(columns):
        x = 500.0 - index * LINE_PITCH
        for row, char in enumerate(column):
            items.append((x, 800.0 - row * BODY_SIZE, char, None))
    return items


def make_pdf(pages: Sequence[Sequence[Item]]) -> bytes:
    """ページごとの文字の置き場所から PDF を組む。"""
    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    to_unicode = add(b"<< /Length %d >>\nstream\n" % len(_CMAP) + _CMAP + b"\nendstream")
    descendant = add(
        b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fake "
        b"/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> "
        b"/DW 1000 /CIDToGIDMap /Identity /FontDescriptor %d 0 R >>" % (len(objects) + 2)
    )
    add(
        b"<< /Type /FontDescriptor /FontName /Fake /Flags 4 /FontBBox [0 -120 1000 880] "
        b"/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>"
    )
    font = add(
        b"<< /Type /Font /Subtype /Type0 /BaseFont /Fake /Encoding /Identity-H "
        b"/DescendantFonts [%d 0 R] /ToUnicode %d 0 R >>" % (descendant, to_unicode)
    )
    pages_id = len(objects) + 1 + 2 * len(pages)
    page_ids: list[int] = []
    for items in pages:
        content = "\n".join(
            f"BT /F1 {size or BODY_SIZE} Tf {x} {y} Td <{''.join(f'{ord(c):04X}' for c in text)}> Tj ET"
            for x, y, text, size in items
        ).encode()
        stream = add(b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream")
        page_ids.append(add(
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 595 842] /Contents %d 0 R "
            b"/Resources << /Font << /F1 %d 0 R >> >> >>" % (pages_id, stream, font)
        ))
    kids = b" ".join(b"%d 0 R" % page_id for page_id in page_ids)
    assert add(b"<< /Type /Pages /Kids [" + kids + b"] /Count %d >>" % len(page_ids)) == pages_id
    catalog = add(b"<< /Type /Catalog /Pages %d 0 R >>" % pages_id)

    out = bytearray(b"%PDF-1.7\n")
    offsets: list[int] = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1, catalog, xref
    )
    return bytes(out)
