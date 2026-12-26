"""EPUB を、青空文庫の形の文字列にする（docs/NOVEL_DESIGN.md §1 の 4）。

段落化は TXT と共有する（aozora.parse_aozora）。ここでは EPUB の中身を
「1行目に題名、2行目に著者、空行、本文」の形に並べるだけにする。

- 読む順: META-INF/container.xml → OPF の spine の順。目次（properties="nav"）と
  linear="no" の文書は読まない
- ルビ（ruby/rt）は ｜漢字《かんじ》 にする。rp（読みを囲む括弧）は捨てる
- h1〜h6 と、class に midashi を含むまとまりは章の見出し、空の段落（<p><br/></p>）は場面の区切りにする
- 新しい部品は使わない（標準ライブラリの zipfile・xml.etree・html.parser）
"""

import posixpath
import re
import zipfile
from html.parser import HTMLParser
from io import BytesIO
from urllib.parse import unquote
from xml.etree import ElementTree

from api.novel.aozora import decode_text

# 読む1ファイル（container.xml・OPF・本文の XHTML）の、展開後の上限。zip 爆弾を読まない
MAX_UNPACKED_BYTES = 8 * 1024 * 1024

_TEXT_TYPES = ("application/xhtml+xml", "text/html")
_HEADINGS = {"h1", "h2", "h3", "h4", "h5", "h6"}
_BLOCKS = _HEADINGS | {"p", "div", "li", "blockquote", "section", "article", "dd", "dt"}
_SKIPPED = {"head", "script", "style", "nav"}
# 行頭がこれなら、<br/> の後でも新しい段落とみなす（字下げ・会話・心の声）
_PARAGRAPH_START = ("\u3000", "「", "『", "（")
_RULE_ONLY = re.compile(r"^[-－―ー]+$")


class EpubError(ValueError):
    """EPUB として読めない。"""


def epub_to_aozora(data: bytes, fallback_title: str = "") -> str:
    """EPUB を、parse_aozora で読める文字列にする。

    Args:
        data: EPUB の中身。
        fallback_title: OPF に題名が無いときの題名（ファイル名から付ける）。

    Returns:
        青空文庫の形の文字列。

    Raises:
        EpubError: zip でない・必要なファイルが無い・本文が無い・大きすぎる場合。
    """
    try:
        archive = zipfile.ZipFile(BytesIO(data))
    except zipfile.BadZipFile:
        raise EpubError("EPUB（zip）として開けません。ファイルが壊れていないか確かめてください") from None
    with archive:
        _refuse_drm(archive)
        opf_path = _rootfile(archive)
        package = _xml(archive, opf_path)
        title = _metadata(package, "title") or fallback_title
        author = _metadata(package, "creator")
        lines: list[str] = []
        for path in _spine_paths(package, posixpath.dirname(opf_path)):
            if path in archive.namelist():
                lines.extend(_body_lines(decode_text(_read(archive, path))))
    if not any(line.strip() for line in lines):
        raise EpubError("EPUB に本文が見つかりません（spine の文書に段落がありません）")
    return "\n".join([" ".join(title.split()), " ".join(author.split()), "", *lines])


# フォントの難読化（DRM ではない。本文は平文のまま）。EPUB の仕様（OCF）と Adobe の方式
_FONT_OBFUSCATION = {"http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"}


def _refuse_drm(archive: zipfile.ZipFile) -> None:
    """DRM（コピー防止）のある EPUB なら、理由の分かる案内で断る。

    権利の情報（META-INF/rights.xml）があるか、フォントの難読化ではない暗号が
    META-INF/encryption.xml に書かれていれば DRM とみなす。DRM は外さない（外し方も案内しない）。
    """
    names = set(archive.namelist())
    drm = "META-INF/rights.xml" in names
    if not drm and "META-INF/encryption.xml" in names:
        try:
            root = ElementTree.fromstring(archive.read("META-INF/encryption.xml"))
        except ElementTree.ParseError:
            root = None
        algorithms = [element.get("Algorithm", "") for element in (root.iter() if root is not None else [])
                      if _local(element.tag) == "EncryptionMethod"]
        drm = root is None or any(algorithm not in _FONT_OBFUSCATION for algorithm in algorithms)
    if drm:
        raise EpubError(
            "この EPUB は DRM（コピー防止）で保護されているので読めません。"
            "DRM の無い版（出版社や作者が DRM なしで配っている物、青空文庫など）を使ってください"
        )


def _read(archive: zipfile.ZipFile, path: str) -> bytes:
    """1ファイルを読む。展開後が大きすぎれば断る。"""
    try:
        info = archive.getinfo(path)
    except KeyError:
        raise EpubError(f"EPUB に {path} がありません") from None
    if info.file_size > MAX_UNPACKED_BYTES:
        raise EpubError(f"EPUB の {path} が大きすぎます（展開後 {info.file_size:,} バイト）")
    return archive.read(info)


def _xml(archive: zipfile.ZipFile, path: str) -> ElementTree.Element:
    try:
        return ElementTree.fromstring(_read(archive, path))
    except ElementTree.ParseError as error:
        raise EpubError(f"EPUB の {path} を読めません: {error}") from None


def _local(tag: str) -> str:
    """名前空間を除いたタグ名。"""
    return tag.rsplit("}", 1)[-1]


def _rootfile(archive: zipfile.ZipFile) -> str:
    """container.xml が指す OPF の置き場所。"""
    container = _xml(archive, "META-INF/container.xml")
    for element in container.iter():
        if _local(element.tag) == "rootfile" and element.get("full-path"):
            return element.get("full-path", "")
    raise EpubError("EPUB の container.xml に、OPF の置き場所が書かれていません")


def _metadata(package: ElementTree.Element, name: str) -> str:
    for element in package.iter():
        if _local(element.tag) == name and (element.text or "").strip():
            return (element.text or "").strip()
    return ""


def _spine_paths(package: ElementTree.Element, base: str) -> list[str]:
    """spine の順の、本文の文書の zip の中の置き場所。zip の外を指すものは除く。"""
    items: dict[str, ElementTree.Element] = {
        element.get("id", ""): element
        for element in package.iter()
        if _local(element.tag) == "item"
    }
    paths: list[str] = []
    for ref in package.iter():
        if _local(ref.tag) != "itemref" or ref.get("linear") == "no":
            continue
        item = items.get(ref.get("idref", ""))
        if item is None or item.get("media-type") not in _TEXT_TYPES:
            continue
        if "nav" in (item.get("properties") or "").split():
            continue
        href = unquote((item.get("href") or "").split("#", 1)[0])
        path = posixpath.normpath(posixpath.join(base, href))
        if href and not href.startswith("/") and not path.startswith(".."):
            paths.append(path)
    return paths


def _body_lines(html: str) -> list[str]:
    parser = _BodyParser()
    parser.feed(html)
    parser.close()
    parser.flush()
    return parser.lines


def _escape(text: str) -> str:
    """本文の字のうち、青空文庫の記法と読まれるものを置き換える。"""
    return text.replace("《", "≪").replace("》", "≫").replace("｜", "|").replace("［＃", "［")


def _is_heading_class(attrs: list[tuple[str, str | None]]) -> bool:
    """class に midashi を含むまとまりか（青空文庫から EPUB を作る道具は、見出しを
    `<p class="o-midashi">` や `<div class="naka-midashi">` で書くことがある）。"""
    classes = " ".join(value or "" for name, value in attrs if name == "class")
    return "midashi" in classes.lower()


class _BodyParser(HTMLParser):
    """XHTML の本文を、青空文庫の形の行にする。"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.lines: list[str] = []
        self._rows: list[str] = [""]  # 今のまとまりの、<br/> で切った行
        self._heading = False
        self._skip = 0
        self._ruby: list[str] | None = None  # ルビの付く字（rt の前まで）
        self._rt: list[str] | None = None
        self._rp = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in _SKIPPED:
            self._skip += 1
        elif self._skip:
            return
        elif tag in _BLOCKS:
            self.flush()
            self._heading = tag in _HEADINGS or _is_heading_class(attrs)
        elif tag == "br":
            self._rows.append("")
        elif tag == "hr":
            self.flush()
            self.lines.append("")
        elif tag == "ruby":
            self._ruby = []
        elif tag == "rt" and self._ruby is not None:
            self._rt = []
        elif tag == "rp":
            self._rp += 1

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if tag in _SKIPPED:
            self._skip = max(0, self._skip - 1)
        elif self._skip:
            return
        elif tag == "rt" and self._rt is not None and self._ruby is not None:
            base, reading = "".join(self._ruby), "".join(self._rt)
            self._write(f"｜{base}《{reading}》" if base and reading else base)
            self._ruby, self._rt = [], None
        elif tag == "rp":
            self._rp = max(0, self._rp - 1)
        elif tag == "ruby" and self._ruby is not None:
            rest = "".join(self._ruby)
            self._ruby = self._rt = None
            self._write(rest)
        elif tag in _BLOCKS:
            empty = not "".join(self._rows).strip()
            self.flush()
            if tag == "p" and empty:
                self.lines.append("")  # 空の段落は場面の区切り

    def handle_data(self, data: str) -> None:
        if self._skip or self._rp:
            return
        text = _escape("".join(data.splitlines()))
        if self._rt is not None:
            self._rt.append(text)
        elif self._ruby is not None:
            self._ruby.append(text)
        else:
            self._write(text)

    def _write(self, text: str) -> None:
        self._rows[-1] += text

    def flush(self) -> None:
        """今のまとまりを行にする。<br/> の後は、字下げや会話で始まるときだけ段落を分ける。"""
        paragraphs: list[str] = []
        for row in self._rows:
            if not row.strip(" \t"):
                continue
            if paragraphs and not row.startswith(_PARAGRAPH_START):
                paragraphs[-1] += row.strip(" \t")
            else:
                paragraphs.append(row.strip(" \t"))
        for text in paragraphs:
            if _RULE_ONLY.match(text.strip("\u3000")):
                continue  # 破線だけの行は、青空文庫の凡例の区切りと読まれてしまう
            if self._heading:
                self.lines.append(f"［＃大見出し］{text.strip(chr(0x3000))}［＃大見出し終わり］")
            else:
                self.lines.append(text)
        self._rows = [""]
        self._heading = False
