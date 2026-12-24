"""文字誤り率（CER）の計算。文字起こしの正しさを測る（docs/NOVEL_DESIGN.md §4）。

CER = 編集距離（置換・挿入・脱落の最小の数）÷ 正解の字数。
"""

import re
from collections import Counter
from collections.abc import Iterable

_SPACES = re.compile(r"\s+")
# 印刷された形では見分けられない記号をそろえる。漢字の字体の違いはそろえない
_LOOKALIKES = str.maketrans({"—": "―", "─": "―", "～": "〜"})
_FULLWIDTH_ASCII = {code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F) if chr(code) != "～"}


def normalize(text: str) -> str:
    """空白を除き、見た目が同じ記号と全角の英数字をそろえる。

    Args:
        text: 文字列。

    Returns:
        比べるための文字列。
    """
    return _SPACES.sub("", text).translate(_LOOKALIKES).translate(_FULLWIDTH_ASCII)


def edit_distance(a: str, b: str) -> int:
    """編集距離。1万字どうしでも 1 秒かからない。

    表を1マスずつ埋める代わりに、1列分の増減をビットの並びで持ってまとめて進める
    （Myers 1999、Hyyrö 2003 のビット並列の方法）。

    Args:
        a: 文字列。
        b: 文字列。

    Returns:
        置換・挿入・脱落の最小の数。
    """
    if not a:
        return len(b)
    positions: dict[str, int] = {}
    for index, char in enumerate(a):
        positions[char] = positions.get(char, 0) | (1 << index)
    mask = (1 << len(a)) - 1
    last = 1 << (len(a) - 1)
    # plus / minus: 縦に隣り合うマスの差が +1 / -1 の位置
    plus, minus, distance = mask, 0, len(a)
    for char in b:
        match = positions.get(char, 0)
        diagonal = (((match & plus) + plus) ^ plus) | match | minus
        row_plus = minus | (~(diagonal | plus) & mask)
        row_minus = plus & diagonal
        distance += bool(row_plus & last) - bool(row_minus & last)
        row_plus = (row_plus << 1) | 1
        row_minus <<= 1
        plus = (row_minus | ~(diagonal | row_plus)) & mask
        minus = row_plus & diagonal & mask
    return distance


def character_error_rate(truth: str, found: str) -> float:
    """文字誤り率。normalize でそろえてから比べる。

    Args:
        truth: 正解の文。
        found: 起こした文。

    Returns:
        CER（0 が完全な一致。余分な字が多いと 1 を超える）。

    Raises:
        ValueError: 正解が空の場合。
    """
    truth, found = normalize(truth), normalize(found)
    if not truth:
        raise ValueError("正解の文が空です")
    return edit_distance(truth, found) / len(truth)


def ruby_match(
    truth: Iterable[tuple[str, str]], found: Iterable[tuple[str, str]]
) -> tuple[int, int, int]:
    """ルビの（付く文字, 読み）の組が一致した数。

    Args:
        truth: 正解の組。
        found: 起こした組。

    Returns:
        （一致した数, 正解の数, 起こした数）。
    """
    expected, actual = Counter(truth), Counter(found)
    return (expected & actual).total(), expected.total(), actual.total()
