"""青空文庫の形の TXT を、章と段落に分ける。

書式は青空文庫の注記の説明（https://www.aozora.gr.jp/annotation/ 、2026-12-24 に確認）に従う。

- ルビ《》は読みとして別に持ち、本文からは外す。範囲は「｜」があればそこから、
  無ければ直前の漢字の続き
- 注記［＃…］は、見出し（章の区切り）と改ページ（シーンの区切りの候補）だけを使い、
  ほかは外す。外字は U+ の符号があればその文字に、無ければ〓にする
- 冒頭の題名・著者と凡例（破線で囲まれた部分）、末尾の「底本：」以下は段落にしない

標準ライブラリだけで読む（新しい部品を足さない）。
"""

import hashlib
import re
from dataclasses import dataclass, field

NARRATION = "地の文"
DIALOGUE = "会話"
THOUGHT = "心の声"

_LEGEND_RULE = re.compile(r"^-{10,}$")
_HEADING = re.compile(r"［＃「([^」]+)」は[大中小]見出し］")
_HEADING_BLOCK = re.compile(r"［＃[大中小]見出し］(.+?)［＃[大中小]見出し終わり］")
_PAGE_BREAK = re.compile(r"［＃改(ページ|丁|見開き|段)］")
_GAIJI = re.compile(r"※［＃[^］]*］")
_UNICODE = re.compile(r"U\+([0-9A-Fa-f]{4,6})")
_NOTE = re.compile(r"［＃[^］]*］")
_RUBY = re.compile(r"《([^》]*)》")
_SCENE_MARK = re.compile(r"^[＊*◇◆□■○●☆★・\s]+$")
# ルビの付く漢字の続きとみなす字（正規表現の文字の組）
KANJI_CLASS = r"[\u3400-\u9fff\uf900-\ufaff々〆ヶ〓\U00020000-\U0003ffff]"
_KANJI = re.compile(KANJI_CLASS)
# 字下げなどの注記が付いた行は、括弧で始まっても心の声にしない（注記・結びの文のため）
_INDENT_NOTE = re.compile(r"^［＃(地付き|地から|ここから|[０-９0-9]+字下げ)")


@dataclass(frozen=True)
class Ruby:
    """本文の一部に付いた読み。

    Attributes:
        base: 読みの付く文字列。
        reading: 読み。
        start: ルビを外した本文の中での、base の開始位置。
    """

    base: str
    reading: str
    start: int


@dataclass(frozen=True)
class Paragraph:
    """段落（漫画のコマに当たる単位）。

    Attributes:
        paragraph_id: 変わらない ID。本文の文字列と出現番号から作る。
        number: 章の中の通し番号（1 から）。
        text: ルビと注記を外した本文。
        kind: 地の文・会話・心の声（規則で付けた初期値）。
        rubies: 読み。
        break_before: 直前に空行・改ページ・区切りの記号がある（シーンの区切りの候補）。
    """

    paragraph_id: str
    number: int
    text: str
    kind: str
    rubies: tuple[Ruby, ...] = ()
    break_before: bool = False


@dataclass
class Chapter:
    """章（シートの `タイトル`）。"""

    title: str
    paragraphs: list[Paragraph] = field(default_factory=list)


@dataclass(frozen=True)
class PartInfo:
    """作品を分けて起こしたときの1回分を、前後の回とつなぐための情報（つなぐのは GAS）。

    Attributes:
        head: 最初の段落の頭。前からの続きなら HEAD_CONTINUES、前に空行があれば HEAD_BREAK、
            どちらでもなければ HEAD_NEW。
        tail_break: 最後の段落の後に空行がある。
        name_counts: 似た字を含む並びの数（names.py）。後の回で名前を寄せるために足し合わせる。
    """

    head: str
    tail_break: bool
    name_counts: dict[str, int]


HEAD_CONTINUES = "continues"
HEAD_BREAK = "break"
HEAD_NEW = "new"


@dataclass
class NovelDocument:
    """取り込んだ作品。

    Attributes:
        title: 題名。
        author: 著者。
        chapters: 章の列。見出しが無ければ、題名を名前にした1章。
        colophon: 末尾の記載事項（底本など）。出典の記録に使う。
        part: 分けて起こした1回分の情報。画像・PDF の文字起こしのときだけ入る。
    """

    title: str
    author: str
    chapters: list[Chapter]
    colophon: str = ""
    part: PartInfo | None = None


def decode_text(data: bytes) -> str:
    """UTF-8（BOM 付きも可）か Shift_JIS（CP932）として読み、改行を LF にそろえる。

    Args:
        data: ファイルの中身。

    Returns:
        文字列。
    """
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("cp932", errors="replace")
    return text.replace("\r\n", "\n").replace("\r", "\n")


def parse_aozora(text: str) -> NovelDocument:
    """青空文庫の形の文字列を、章と段落に分ける。

    Args:
        text: decode_text で読んだ文字列。

    Returns:
        取り込んだ作品。
    """
    lines = text.lstrip("\ufeff").split("\n")
    title = lines[0].strip() if lines else ""
    author = lines[1].strip() if len(lines) > 1 else ""
    body, colophon = _split_colophon(_drop_legend(lines[2:]))

    chapters: list[Chapter] = []
    current: Chapter | None = None
    pending_break = False
    seen: dict[str, int] = {}

    for raw in body:
        line = raw.rstrip()
        heading = _heading_of(line)
        if heading is not None:
            current = Chapter(title=heading)
            chapters.append(current)
            pending_break = False
            continue
        if _PAGE_BREAK.search(line) and not _strip_notes(line).strip():
            pending_break = True
            continue
        content = _strip_notes(_replace_gaiji(line)).strip().lstrip("\u3000").strip()
        if not content or _SCENE_MARK.match(content):
            pending_break = True
            continue

        if current is None:
            current = Chapter(title=title)
            chapters.append(current)
        plain, rubies = _extract_ruby(content)
        number = len(current.paragraphs) + 1
        current.paragraphs.append(Paragraph(
            paragraph_id=_paragraph_id(plain, seen),
            number=number,
            text=plain,
            kind=_kind_of(plain, raw),
            rubies=tuple(rubies),
            break_before=pending_break and number > 1,
        ))
        pending_break = False

    return NovelDocument(title=title, author=author, chapters=chapters, colophon=colophon)


def _drop_legend(lines: list[str]) -> list[str]:
    """冒頭の凡例（破線で囲まれた部分）を外す。"""
    rules = [i for i, line in enumerate(lines[:60]) if _LEGEND_RULE.match(line.strip())]
    if len(rules) >= 2:
        return lines[rules[1] + 1:]
    return lines


def _split_colophon(lines: list[str]) -> tuple[list[str], str]:
    """末尾の「底本：」以下を、本文と分ける。"""
    for index in range(len(lines) - 1, -1, -1):
        if lines[index].startswith("底本："):
            return lines[:index], "\n".join(lines[index:]).strip()
    return lines, ""


def _heading_of(line: str) -> str | None:
    """見出しの行なら、見出しの文字列を返す。"""
    block = _HEADING_BLOCK.search(line)
    if block:
        return _RUBY.sub("", _strip_notes(block.group(1))).replace("｜", "").strip()
    match = _HEADING.search(line)
    if match:
        return _RUBY.sub("", match.group(1)).replace("｜", "").strip()
    return None


def _replace_gaiji(line: str) -> str:
    """外字の注記を、U+ の符号があればその文字に、無ければ〓にする。"""
    def repl(match: re.Match[str]) -> str:
        code = _UNICODE.search(match.group(0))
        return chr(int(code.group(1), 16)) if code else "〓"

    return _GAIJI.sub(repl, line)


def _strip_notes(line: str) -> str:
    """注記［＃…］を外す。"""
    return _NOTE.sub("", line)


def _extract_ruby(text: str) -> tuple[str, list[Ruby]]:
    """ルビを外した本文と、読みの一覧を返す。"""
    out: list[str] = []
    rubies: list[Ruby] = []
    marker: int | None = None  # 「｜」の位置（out の長さ）
    last_end = 0  # 前のルビの付く字の終わり。後のルビの付く字を、ここより前に広げない
    index = 0
    while index < len(text):
        char = text[index]
        if char == "｜":
            marker = len(out)
            index += 1
            continue
        if char == "《":
            end = text.find("》", index)
            if end < 0:
                out.append(char)
                index += 1
                continue
            reading = text[index + 1:end]
            start = marker if marker is not None else max(_kanji_run_start(out), last_end)
            base = "".join(out[start:])
            if base:
                rubies.append(Ruby(base=base, reading=reading, start=start))
                last_end = len(out)
            marker = None
            index = end + 1
            continue
        out.append(char)
        index += 1
    return "".join(out), rubies


def _kanji_run_start(chars: list[str]) -> int:
    """末尾から続く漢字の始まりの位置。"""
    start = len(chars)
    while start > 0 and _KANJI.match(chars[start - 1]):
        start -= 1
    return start


def _kind_of(text: str, raw: str) -> str:
    """規則で段落の種類を決める（モデルが後で直せる初期値）。"""
    if text.startswith(("「", "『")):
        return DIALOGUE
    if text.startswith(("（", "(")) and not _INDENT_NOTE.match(raw.strip()):
        return THOUGHT
    return NARRATION


def _paragraph_id(text: str, seen: dict[str, int]) -> str:
    """本文のハッシュと出現番号から、変わらない ID を作る。"""
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()[:12]
    seen[digest] = seen.get(digest, 0) + 1
    count = seen[digest]
    return f"t{digest}" if count == 1 else f"t{digest}-{count}"
