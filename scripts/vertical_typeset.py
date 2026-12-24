"""小説の段落を、縦書き・ルビつきのページ画像に組む（文字起こしの測定用）。

文庫の体裁に近い、行頭の字下げ・行末のぶら下げ・右側のルビ・見開きだけを再現する。
フォントの縦書き用の字形（OpenType の vert）は使わず、横書きの字形を回す・ずらす。
Pillow だけで動き、フォントを選ばないため。
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass

from PIL import Image, ImageDraw, ImageFont

from api.novel.aozora import NARRATION, Paragraph

FontLoader = Callable[[int], ImageFont.FreeTypeFont]

# 行の頭に置かない字。前の行の末尾にぶら下げる（MAX_HANGING 字まで）
_NO_LINE_START = frozenset("、。，．」』）〉》】〕！？")
MAX_HANGING = 2

# 縦書きで時計回りに回す記号
_TURNED = frozenset("「」『』（）()〈〉《》≪≫【】〔〕［］[]―—─…‥－-＝=：；")
# 縦書きで対角線に折り返す記号（回すと、起筆の向きが逆になる）
_MIRRORED = frozenset("ー〜～")
_PUNCTUATION = frozenset("、。，．")
_SMALL_KANA = frozenset("ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ")

# 字の枠の上端から基線までの高さ（和文フォントの標準の割合）
_ASCENT = 0.88
# 行と行の間隔（字の大きさに対する倍率）。間にルビが入る
_LINE_PITCH = 1.75
_MARGIN = 2.5


@dataclass(frozen=True)
class Line:
    """縦書きの1行。

    Attributes:
        text: 行の文字列（字下げの空白を含む）。
        rubies: （行の中の開始, 終了, 読み）。
    """

    text: str
    rubies: tuple[tuple[int, int, str], ...] = ()


def layout_pages(
    paragraphs: Sequence[Paragraph], chars_per_line: int, lines_per_page: int
) -> list[list[Line]]:
    """段落を行に折り、ページに分ける。

    Args:
        paragraphs: 段落。
        chars_per_line: 1行の字数。
        lines_per_page: 1ページの行数。

    Returns:
        ページごとの行。
    """
    lines: list[Line] = []
    for paragraph in paragraphs:
        if paragraph.break_before:
            lines.append(Line(""))
        lines.extend(_break_lines(paragraph, chars_per_line))
    return [lines[i:i + lines_per_page] for i in range(0, len(lines), lines_per_page)]


def _break_lines(paragraph: Paragraph, chars_per_line: int) -> list[Line]:
    """1段落を行に折る。地の文は1字下げる。"""
    indent = "　" if paragraph.kind == NARRATION else ""
    text = indent + paragraph.text
    lines = []
    start = 0
    while start < len(text):
        end = min(start + chars_per_line, len(text))
        limit = end + MAX_HANGING
        while end < min(limit, len(text)) and text[end] in _NO_LINE_START:
            end += 1
        rubies = []
        for ruby in paragraph.rubies:
            first = ruby.start + len(indent)
            left, right = max(first, start), min(first + len(ruby.base), end)
            if left < right:
                # 行をまたぐルビは、字数の割合で読みを分ける
                ratio = len(ruby.reading) / len(ruby.base)
                reading = ruby.reading[round((left - first) * ratio):round((right - first) * ratio)]
                rubies.append((left - start, right - start, reading))
        lines.append(Line(text[start:end], tuple(rubies)))
        start = end
    return lines


def vertical_form(cell: Image.Image, char: str) -> Image.Image:
    """横書きの字形を、縦書きの向きと位置に直す。

    Args:
        cell: 1字分の正方形の画像（字が 255、地が 0）。
        char: 字。

    Returns:
        縦書きの形の画像。
    """
    if char in _TURNED:
        return cell.transpose(Image.Transpose.ROTATE_270)
    if char in _MIRRORED:
        return cell.transpose(Image.Transpose.TRANSPOSE)
    shift = 0.6 if char in _PUNCTUATION else 0.12 if char in _SMALL_KANA else 0
    if not shift:
        return cell
    offset = round(cell.width * shift)
    moved = Image.new("L", cell.size, 0)
    moved.paste(cell, (offset, -offset))
    return moved


def _draw_char(
    page: Image.Image, char: str, x: float, y: float, font: ImageFont.FreeTypeFont, size: int
) -> None:
    """（x, y）を枠の左上として1字を置く。"""
    if char.isspace():
        return
    cell = Image.new("L", (size, size), 0)
    ImageDraw.Draw(cell).text((size / 2, size * _ASCENT), char, fill=255, font=font, anchor="ms")
    page.paste(0, (round(x), round(y)), vertical_form(cell, char))


def draw_page(
    lines: Sequence[Line], load_font: FontLoader, size: int, chars_per_line: int,
    lines_per_page: int,
) -> Image.Image:
    """1ページを描く。

    Args:
        lines: 右から左へ並べる行。
        load_font: 大きさ（px）からフォントを作る関数。
        size: 本文の字の大きさ px。
        chars_per_line: 1行の字数（紙の高さを決める）。
        lines_per_page: 1ページの行数（紙の幅を決める）。

    Returns:
        白地に黒のページ画像（グレースケール）。
    """
    margin = round(size * _MARGIN)
    pitch = round(size * _LINE_PITCH)
    page = Image.new("L", (
        margin * 2 + pitch * lines_per_page,
        margin * 2 + size * (chars_per_line + MAX_HANGING),
    ), 255)
    ruby_size = size // 2
    font, ruby_font = load_font(size), load_font(ruby_size)
    for index, line in enumerate(lines):
        x = page.width - margin - pitch * index - size
        for offset, char in enumerate(line.text):
            _draw_char(page, char, x, margin + size * offset, font, size)
        for start, end, reading in line.rubies:
            middle = margin + size * (start + end) / 2
            top = middle - ruby_size * len(reading) / 2
            for offset, char in enumerate(reading):
                _draw_char(page, char, x + size, top + ruby_size * offset, ruby_font, ruby_size)
    return page


def join_spread(first: Image.Image, second: Image.Image) -> Image.Image:
    """先に読むページを右、次のページを左に置いた見開きにする。"""
    spread = Image.new("L", (first.width + second.width, first.height), 255)
    spread.paste(second, (0, 0))
    spread.paste(first, (second.width, 0))
    return spread
