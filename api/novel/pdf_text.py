"""文字の層のある PDF を、AI を使わずに青空文庫の形の文字列にする（docs/NOVEL_DESIGN.md §1 の 3）。

ブラウザの印刷で作った PDF など、横書きで文字の層のあるものを想定する。次のときは
None を返し、呼び出し側は画像の文字起こし（transcribe.py）に回す。

- 縦書き（続く字が縦に並ぶ）: pdfium の取り出す順が列の順と合うとは限らないため
- 文字がわずか（スキャンした PDF に、題名だけ文字が入っているものなど）
- PDF として開けない

段落は行の形で決める。字下げ（行の左端が1字分右）・会話で始まる行と、満行でない行の
次の行から新しい段落にする。行の右端は禁則や約物で1字ほどばらつくので、満行の基準は
右端の上位（90 パーセンタイル）から SHORT_LINE_CHARS 字分の幅を見込む。
行の間が大きく空いていれば場面の区切り、大きい字の行は章の見出しにする。
ルビ（本文より小さい字。pdfium は本文の行に混ぜて取り出すことがある）とページ番号は
本文に入れない。pdfium が字の間の空きに足した空白も捨てる（ルビの付く字の間に入る）。
"""

import re
from dataclasses import dataclass
from statistics import median

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

# 本文が1ページあたりこの字数に満たなければ、文字の層は使えないとみなす
MIN_CHARS_PER_PAGE = 20
# 続く字の組のうち、縦に並ぶものがこの割合を超えたら縦書きとみなす
VERTICAL_SHARE = 0.5
# 本文の字の大きさに対する比。これより小さい行はルビや注、大きい行は見出しとする
SMALL_RATIO = 0.7
HEADING_RATIO = 1.3
# 行の右端が、満行の右端よりこの字数分以上手前なら満行でない。
# Chrome で印刷した走れメロスでは、満行の右端が 1.5 字ほどばらついた
SHORT_LINE_CHARS = 2.0
# 行の左端が、本文の左端よりこの字数分以上右なら字下げ
INDENT_CHARS = 0.5
# 字の間がこの字数分以上空いていれば、全角空白とみなす
SPACE_GAP_CHARS = 0.8
# 行の間が、ふつうの行送りのこの倍を超えたら場面の区切り
BREAK_GAP_RATIO = 1.6

_PARAGRAPH_START = ("\u3000", "「", "『", "（")
_PAGE_NUMBER = re.compile(r"^[-－―\s]*[0-9０-９ivxlcIVXLC]+[-－―\s]*$")
_LINE_BREAKS = "\r\n"


@dataclass(frozen=True)
class _Char:
    text: str
    left: float
    bottom: float
    right: float
    top: float
    size: float  # 字の大きさ（pt）


@dataclass(frozen=True)
class _Line:
    """1ページの中の1行。"""

    text: str
    left: float
    right: float
    bottom: float
    size: float  # 字の大きさの中央値


def pdf_text_to_aozora(data: bytes, title: str) -> str | None:
    """文字の層から、parse_aozora で読める文字列を作る。

    Args:
        data: PDF の中身。
        title: 題名（ファイル名から付ける）。

    Returns:
        青空文庫の形の文字列。文字の層が使えなければ None。
    """
    try:
        pdf = pdfium.PdfDocument(data)
    except pdfium.PdfiumError:
        return None
    try:
        pages = [_page_chars(pdf[index]) for index in range(len(pdf))]
    finally:
        pdf.close()

    chars = [char for page in pages for char in page if char.text.strip()]
    if not pages or len(chars) < MIN_CHARS_PER_PAGE * len(pages) or _is_vertical(pages):
        return None
    size = median(char.size for char in chars)
    # 位置の判定（満行・字下げ・空き）は、字の大きさではなく字の幅で測る。
    # Chrome の PDF では、大きさ 14.66 に対して全角の字の幅が 11pt だった
    em = median(char.right - char.left for char in chars)
    lines_by_page = [_lines(page, size) for page in pages]
    lines = _aozora_lines(lines_by_page, size, em)
    if sum(len(line) for line in lines) < MIN_CHARS_PER_PAGE * len(pages):
        return None
    return "\n".join([" ".join(title.split()), "", *lines])


def _page_chars(page: pdfium.PdfPage) -> list[_Char]:
    """1ページの字と、その位置。pdfium が足した改行も字として残す。"""
    textpage = page.get_textpage()
    try:
        count = textpage.count_chars()
        whole = textpage.get_text_range()
        texts = list(whole) if len(whole) == count else [
            textpage.get_text_range(index, 1) for index in range(count)
        ]
        chars: list[_Char] = []
        for index, text in enumerate(texts):
            generated = pdfium_c.FPDFText_IsGenerated(textpage.raw, index) == 1
            if generated and text not in _LINE_BREAKS:
                continue  # 字の間の空きに pdfium が足した空白
            left, bottom, right, top = textpage.get_charbox(index, loose=True)
            size = pdfium_c.FPDFText_GetFontSize(textpage.raw, index)
            chars.append(_Char(text, left, bottom, right, top, size))
        return chars
    finally:
        textpage.close()


def _is_vertical(pages: list[list[_Char]]) -> bool:
    """続く字が縦に並ぶ組が多ければ縦書き。"""
    vertical = total = 0
    for page in pages:
        visible = [char for char in page if char.text.strip()]
        for before, after in zip(visible, visible[1:]):
            dx = abs((after.left + after.right) - (before.left + before.right)) / 2
            dy = abs((after.bottom + after.top) - (before.bottom + before.top)) / 2
            total += 1
            vertical += dy > dx
    return total > 0 and vertical / total > VERTICAL_SHARE


def _lines(chars: list[_Char], size: float) -> list[_Line]:
    """pdfium の改行で行に分ける。本文より小さい字（ルビ）は除く。"""
    lines: list[_Line] = []
    current: list[_Char] = []
    for char in [*chars, _Char("\n", 0, 0, 0, 0, 0)]:
        if char.text in _LINE_BREAKS:
            current = [c for c in current if c.size >= size * SMALL_RATIO]
            visible = [c for c in current if c.text.strip()]
            if visible:
                lines.append(_Line(
                    text=_join_chars(current, size),
                    left=min(c.left for c in visible),
                    right=max(c.right for c in visible),
                    bottom=median(c.bottom for c in visible),
                    size=median(c.size for c in visible),
                ))
            current = []
        else:
            current.append(char)
    return lines


def _join_chars(chars: list[_Char], size: float) -> str:
    """行の字をつなぐ。字の間が前の字の幅の SPACE_GAP_CHARS 倍以上空いていれば、全角空白を入れる。

    Chrome で印刷した PDF では、文中の全角空白が字として入らない（走れメロスの「走れ！　メロス」）。
    ルビの付く字の間の空き（半字ほど）は空白にしない。
    """
    out: list[str] = []
    previous: _Char | None = None
    for char in chars:
        if not char.text.strip():
            out.append(char.text)
            previous = None  # 空白の字があれば、空きを数えない
            continue
        width = previous.right - previous.left if previous is not None else 0.0
        if previous is not None and char.left - previous.right >= width * SPACE_GAP_CHARS:
            out.append("\u3000")
        out.append(char.text)
        previous = char
    return "".join(out)


def _aozora_lines(pages: list[list[_Line]], size: float, em: float) -> list[str]:
    """行を、青空文庫の形の段落・見出し・空行にする。

    Args:
        pages: ページごとの行。
        size: 本文の字の大きさ（見出しを見分ける）。
        em: 本文の字の幅（満行と字下げを見分ける）。
    """
    body = [[line for line in page if not _PAGE_NUMBER.match(line.text)] for page in pages]
    texts = [line for page in body for line in page if line.size < size * HEADING_RATIO]
    if not texts:
        return []
    full_right = _percentile([line.right for line in texts], 0.9) - em * SHORT_LINE_CHARS
    indent_left = _percentile([line.left for line in texts], 0.1) + em * INDENT_CHARS
    gaps = [
        before.bottom - after.bottom
        for page in body
        for before, after in zip(page, page[1:])
        if before.bottom > after.bottom
    ]
    pitch = median(gaps) if gaps else size

    out: list[str] = []
    joinable = False  # 次の行を、今の段落の続きとしてつなげるか
    for page in body:
        previous: _Line | None = None
        for line in page:
            text = _escape(line.text.rstrip(" \t"))  # 文中の全角空白は、行末に来ても残す
            if previous is not None and previous.bottom - line.bottom > pitch * BREAK_GAP_RATIO:
                out.append("")
                joinable = False
            if line.size >= size * HEADING_RATIO:
                out.append(f"［＃大見出し］{text.strip()}［＃大見出し終わり］")
                joinable = False
            elif joinable and line.left < indent_left and not text.startswith(_PARAGRAPH_START):
                out[-1] += text.strip(" \t")
                joinable = line.right >= full_right
            else:
                out.append(text)
                joinable = line.right >= full_right
            previous = line
    return out


def _percentile(values: list[float], share: float) -> float:
    """小さい方から share の位置の値。"""
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * share))]


def _escape(text: str) -> str:
    """本文の字のうち、青空文庫の記法と読まれるものを置き換える。"""
    return text.replace("《", "≪").replace("》", "≫").replace("｜", "|").replace("［＃", "［")
