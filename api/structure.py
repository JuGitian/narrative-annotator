"""作品構造（話構成）の組み立て。

VLM が読んだページ単位の情報（ページ種別・話タイトル）から chapters 表を
作る。VLM 呼び出しとは分離してあり、ここは純粋関数のみ
（docs/PHASE2_DESIGN.md §1）。
"""

import re
import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass, replace

# 話の本文として数えるページ種別。表紙・目次・奥付・広告は含めない
STORY_PAGE_TYPES = frozenset({"扉", "本編"})

# 目次と一致したときに与える確信度と、食い違ったときの減衰率
TOC_MATCH_CONFIDENCE = 1.0
TOC_MISMATCH_PENALTY = 0.5


@dataclass(frozen=True)
class PageInfo:
    """1ページの読み取り結果。

    Attributes:
        page: ページ番号（1始まり）。
        page_type: 表紙 / 目次 / 扉 / 本編 / 奥付 / 広告 / その他。
        chapter_title: 扉ページから読めた話タイトル。無ければ空文字。
        confidence: 読み取りの確信度 0〜1。
    """

    page: int
    page_type: str
    chapter_title: str = ""
    confidence: float = 0.0


@dataclass(frozen=True)
class Chapter:
    """1話分の範囲。

    Attributes:
        number: 話番号（1始まり）。
        title: 話タイトル。
        start_page: 開始ページ（扉ページ）。
        end_page: 終了ページ。
        confidence: 確信度 0〜1。
        toc_matched: 目次の一覧と一致したか。目次が無ければ None。
        count_matches_toc: 検出した話数が目次の話数と一致するか。
            目次が無ければ None。
    """

    number: int
    title: str
    start_page: int
    end_page: int
    confidence: float
    toc_matched: bool | None = None
    count_matches_toc: bool | None = None

    @property
    def page_count(self) -> int:
        """この話のページ数。"""
        return self.end_page - self.start_page + 1


def build_chapters(pages: Sequence[PageInfo]) -> list[Chapter]:
    """ページ単位の読み取り結果から話の一覧を組み立てる。

    タイトルが読めたページを話の開始とみなし、次の話の開始の直前までを
    その話の範囲とする。最終話の終端は最後の本文ページ（奥付などを除く）。

    Args:
        pages: ページ単位の読み取り結果（順不同で良い）。

    Returns:
        話番号順の Chapter リスト。タイトルページが無ければ空。
    """
    ordered = sorted(pages, key=lambda info: info.page)
    starts = [info for info in ordered if info.chapter_title.strip()]
    if not starts:
        return []

    last_story_page = _last_story_page(ordered, starts[0].page)

    chapters: list[Chapter] = []
    for index, start in enumerate(starts):
        is_last = index == len(starts) - 1
        end_page = last_story_page if is_last else starts[index + 1].page - 1
        chapters.append(
            Chapter(
                number=index + 1,
                title=start.chapter_title.strip(),
                start_page=start.page,
                end_page=max(end_page, start.page),
                confidence=start.confidence,
            )
        )
    return chapters


def _last_story_page(ordered: Sequence[PageInfo], first_start: int) -> int:
    """最初の話以降で、本文として数える最後のページ番号を返す。

    Args:
        ordered: ページ番号順の読み取り結果。
        first_start: 最初の話の開始ページ。

    Returns:
        最後の本文ページ番号。見つからなければ最初の開始ページ。
    """
    story_pages = [
        info.page
        for info in ordered
        if info.page >= first_start and info.page_type in STORY_PAGE_TYPES
    ]
    return max(story_pages) if story_pages else first_start


def cross_check_with_toc(
    chapters: Sequence[Chapter], toc_titles: Sequence[str]
) -> list[Chapter]:
    """目次から読んだ一覧と突き合わせて確信度を補正する。

    扉ページと目次という独立した2つの情報源が一致すれば信頼でき、
    食い違えば人手確認に回す、という判断に使う。

    Args:
        chapters: build_chapters の結果。
        toc_titles: 目次ページから読めた話タイトルの一覧。空なら補正しない。

    Returns:
        確信度と突き合わせ結果を反映した Chapter リスト。
    """
    if not toc_titles:
        return list(chapters)

    normalized_toc = {_normalize_title(title) for title in toc_titles}
    count_matches = len(chapters) == len(toc_titles)

    checked: list[Chapter] = []
    for chapter in chapters:
        matched = _normalize_title(chapter.title) in normalized_toc
        confidence = (
            TOC_MATCH_CONFIDENCE if matched
            else chapter.confidence * TOC_MISMATCH_PENALTY
        )
        checked.append(
            replace(
                chapter,
                confidence=confidence,
                toc_matched=matched,
                count_matches_toc=count_matches,
            )
        )
    return checked


def _normalize_title(title: str) -> str:
    """比較用にタイトルを正規化する。

    全角・半角の違いと空白の入れ方で不一致にしないため、Unicode 正規化を
    かけて空白をすべて除く。

    Args:
        title: 比較したいタイトル。

    Returns:
        正規化した文字列。
    """
    normalized = unicodedata.normalize("NFKC", title)
    return re.sub(r"\s+", "", normalized)
