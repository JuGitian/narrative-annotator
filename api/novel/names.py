"""文字起こしで取り違えた似た字（「巳之助」が「己之助」になるなど）を寄せる。

画像を見るモデルは、形の似た字を取り違えることがある。2026-12-25 の測定では、
「おじいさんのランプ」の「巳之助」93 か所のほかに、「己之助」が 7 か所あった
（docs/novel-quality-1225.md）。次の2つの手がかりで、1字だけ似た字が違う表記を寄せる。

1. 名簿: 作品の登場人物の名簿（_characters_<作品>）にある名前。回数は問わない
2. 本文の多数: 名簿が無くても、本文で何度も出る3字の並びに、まれな並びを寄せる

画像は 1 枚ずつ起こすので、1 回の中の多数だけでは足りない。その回の並びの数（similar_counts）を
返し、GAS が足し合わせて、何度も出た並びを次の回の名簿に足す。

寄せるのは、下の似た字の組の中での1字の違いだけ。名前でない語（「自己」など）は、
3字の並びが一致しないかぎり変えない。
"""

import re
from collections import Counter
from collections.abc import Iterable, Sequence

# 取り違えやすい似た字の組。モデルが実際に取り違えたもの（己/巳）と、字形がほぼ同じものに限る
SIMILAR_GROUPS: tuple[str, ...] = (
    "己巳已",
    "末未",
    "土士",
    "日曰",
    "千干",
    "ー一",
    "カ力",
    "ロ口",
    "エ工",
    "ニ二",
    "ト卜",
    "タ夕",
    "へヘ",
    "べベ",
    "ぺペ",
)
_SIMILAR: dict[str, str] = {
    char: "".join(other for other in group if other != char)
    for group in SIMILAR_GROUPS
    for char in group
}

# 名前に使われうる字（漢字・仮名・長音・々）。句読点・括弧・ルビの記号はまたがない
_NAME_CHAR = re.compile(r"[\u3041-\u309f\u30a0-\u30ff\u4e00-\u9fff々〆]")
_HIRAGANA = re.compile(r"[\u3041-\u309f]")

# 本文の多数で寄せる並びの長さ
WINDOW = 3
# 多い側の最小の回数と、少ない側との比。誤って寄せないよう、大きな差があるときだけにする。
# 比は、PDF を 8 ページずつ起こしたときのランプ（33 対 7）で寄り、3作品で誤りが出ない値
MIN_MAJORITY = 5
MIN_RATIO = 4


def name_fixes(text: str, names: Sequence[str]) -> dict[str, str]:
    """寄せる表記の表（取り違えた表記 → 正しい表記）を作る。

    Args:
        text: 本文（ルビは ｜漢字《かんじ》 の形でよい）。
        names: 登場人物の名簿。空でもよい。

    Returns:
        取り違えた表記 → 正しい表記。名簿による寄せを、本文の多数による寄せより優先する。
    """
    known = {name.strip() for name in names if name.strip()}
    fixes: dict[str, str] = {}
    for name in sorted(known):
        if len(name) < 2:
            continue  # 1字の名前は、ふつうの語と見分けられない
        for variant in _variants(name):
            if variant not in known and variant in text:
                fixes.setdefault(variant, name)

    counts = Counter(_windows(text))
    for window, count in counts.items():
        if count < MIN_MAJORITY:
            continue
        for variant in _variants(window):
            rare = counts.get(variant, 0)
            if rare and count >= rare * MIN_RATIO and variant not in known:
                fixes.setdefault(variant, window)
    return fixes


def similar_counts(text: str) -> dict[str, int]:
    """似た字を含む並びの数。回をまたいで足し合わせ、多く出たものを名簿として使う。

    名簿の名前は回数を問わず寄せるので、助詞のかかる並びを避け、ひらがなの入らないものに限る。

    Args:
        text: 本文（ルビを外したもの）。

    Returns:
        並び → 数。
    """
    return dict(Counter(w for w in _windows(text) if not _HIRAGANA.search(w)))


def apply_fixes(text: str, fixes: dict[str, str]) -> str:
    """表のとおりに置き換える。長い表記から置き換える。"""
    for wrong in sorted(fixes, key=len, reverse=True):
        text = text.replace(wrong, fixes[wrong])
    return text


def _variants(word: str) -> Iterable[str]:
    """1字だけ似た字に替えた表記。"""
    for index, char in enumerate(word):
        for other in _SIMILAR.get(char, ""):
            yield word[:index] + other + word[index + 1:]


def _windows(text: str) -> Iterable[str]:
    """似た字を含み、名前に使われうる字だけでできた、WINDOW 字の並び。"""
    for start in range(len(text) - WINDOW + 1):
        window = text[start:start + WINDOW]
        if any(char in _SIMILAR for char in window) and all(
            _NAME_CHAR.fullmatch(char) for char in window
        ):
            yield window
