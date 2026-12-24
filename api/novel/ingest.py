"""小説のファイルを、形式に応じて段落の形にする。

形式は拡張子で決める。ここでは TXT（青空文庫の形）だけを読む。画像と PDF は AI を
呼ぶため transcribe.py に分けた。EPUB は docs/NOVEL_DESIGN.md §1 の順に足す（JUL-604）。
URL からの取り込みは作らない（同 §1）。
"""

from dataclasses import asdict
from pathlib import PurePosixPath

from api.novel.aozora import NovelDocument, decode_text, parse_aozora

SUPPORTED_SUFFIXES = (".txt",)


class UnsupportedNovelFormat(ValueError):
    """まだ読めない形式のファイル。"""


def ingest_bytes(data: bytes, filename: str) -> NovelDocument:
    """ファイルの中身を、章と段落に分ける。

    Args:
        data: ファイルの中身。
        filename: ファイル名（拡張子で形式を決める）。

    Returns:
        取り込んだ作品。

    Raises:
        UnsupportedNovelFormat: まだ読めない形式の場合。
    """
    suffix = PurePosixPath(filename).suffix.lower()
    if suffix == ".txt":
        return parse_aozora(decode_text(data))
    raise UnsupportedNovelFormat(
        f"この形式（{suffix or '拡張子なし'}）の小説はまだ読めません。"
        f"読める形式: {', '.join(SUPPORTED_SUFFIXES)}"
        "（画像・PDF は文字起こしで読みます。EPUB は対応を進めています）"
    )


def document_to_dict(doc: NovelDocument) -> dict:
    """取り込んだ作品を、API の応答と保存に使う辞書にする。

    Args:
        doc: 取り込んだ作品。

    Returns:
        `{title, author, colophon, paragraph_count, chapters: [{title, paragraphs: [...]}]}`。
    """
    chapters = [
        {
            "title": chapter.title,
            "paragraphs": [
                {**asdict(paragraph), "rubies": [asdict(ruby) for ruby in paragraph.rubies]}
                for paragraph in chapter.paragraphs
            ],
        }
        for chapter in doc.chapters
    ]
    return {
        "title": doc.title,
        "author": doc.author,
        "colophon": doc.colophon,
        "paragraph_count": sum(len(chapter["paragraphs"]) for chapter in chapters),
        "chapters": chapters,
    }
