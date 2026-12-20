"""作品構造（話構成）の組み立てロジックのテスト。

VLM が読んだページ単位の情報から chapters 表を作る純粋関数を検証する。
VLM 呼び出し自体はここでは扱わない（docs/PHASE2_DESIGN.md §1）。
"""

import pytest

from api.structure import PageInfo, build_chapters, cross_check_with_toc


def page(number: int, page_type: str, title: str = "", confidence: float = 0.9):
    return PageInfo(
        page=number, page_type=page_type, chapter_title=title, confidence=confidence
    )


class TestBuildChapters:
    def test_title_pages_start_chapters(self) -> None:
        """扉ページ（タイトルあり）が話の開始になる。"""
        pages = [
            page(1, "表紙"), page(2, "目次"),
            page(3, "扉", "第1話 研修医の夜"),
            page(4, "本編"), page(5, "本編"),
            page(6, "扉", "第2話 ウナギとゴッドハンド"),
            page(7, "本編"),
        ]
        chapters = build_chapters(pages)
        assert [(c.number, c.title, c.start_page, c.end_page) for c in chapters] == [
            (1, "第1話 研修医の夜", 3, 5),
            (2, "第2話 ウナギとゴッドハンド", 6, 7),
        ]

    def test_last_chapter_ends_at_last_story_page(self) -> None:
        """最終話の終端は、奥付などの非本編を除いた最後のページ。"""
        pages = [
            page(1, "扉", "第1話"), page(2, "本編"), page(3, "本編"),
            page(4, "奥付"),
        ]
        chapters = build_chapters(pages)
        assert chapters[0].end_page == 3

    def test_page_count_is_derived(self) -> None:
        pages = [page(3, "扉", "第1話"), page(4, "本編"), page(5, "本編")]
        assert build_chapters(pages)[0].page_count == 3

    def test_pages_before_the_first_chapter_are_excluded(self) -> None:
        """表紙・目次は話に含めない。"""
        pages = [page(1, "表紙"), page(2, "目次"), page(3, "扉", "第1話"), page(4, "本編")]
        chapters = build_chapters(pages)
        assert len(chapters) == 1
        assert chapters[0].start_page == 3

    def test_no_title_pages_yields_no_chapters(self) -> None:
        assert build_chapters([page(1, "表紙"), page(2, "本編")]) == []

    def test_empty_input(self) -> None:
        assert build_chapters([]) == []

    def test_chapter_confidence_comes_from_its_title_page(self) -> None:
        pages = [page(3, "扉", "第1話", confidence=0.4), page(4, "本編")]
        assert build_chapters(pages)[0].confidence == 0.4

    def test_pages_are_sorted_before_building(self) -> None:
        """入力順が乱れていてもページ番号順に組み立てる。"""
        pages = [page(5, "本編"), page(3, "扉", "第1話"), page(4, "本編")]
        chapters = build_chapters(pages)
        assert (chapters[0].start_page, chapters[0].end_page) == (3, 5)


class TestCrossCheckWithToc:
    """目次から読んだ一覧と突き合わせて確信度を補正する。"""

    def test_matching_titles_raise_confidence(self) -> None:
        pages = [page(3, "扉", "第1話 研修医の夜", confidence=0.6), page(4, "本編")]
        chapters = cross_check_with_toc(build_chapters(pages), ["第1話 研修医の夜"])
        assert chapters[0].confidence == 1.0
        assert chapters[0].toc_matched is True

    def test_mismatched_titles_keep_low_confidence(self) -> None:
        pages = [page(3, "扉", "第1話 研修医の朝", confidence=0.8), page(4, "本編")]
        chapters = cross_check_with_toc(build_chapters(pages), ["第1話 研修医の夜"])
        assert chapters[0].confidence < 0.8
        assert chapters[0].toc_matched is False

    def test_ignores_spacing_differences(self) -> None:
        """全角空白や余分な空白の違いで不一致にしない。"""
        pages = [page(3, "扉", "第1話　研修医の夜"), page(4, "本編")]
        chapters = cross_check_with_toc(build_chapters(pages), ["第1話 研修医の夜"])
        assert chapters[0].toc_matched is True

    def test_no_toc_leaves_confidence_unchanged(self) -> None:
        """目次が読めなかった場合は補正しない（判断材料が無いだけ）。"""
        pages = [page(3, "扉", "第1話", confidence=0.7), page(4, "本編")]
        chapters = cross_check_with_toc(build_chapters(pages), [])
        assert chapters[0].confidence == 0.7
        assert chapters[0].toc_matched is None

    @pytest.mark.parametrize("toc_count,expected", [(2, True), (3, False)])
    def test_reports_count_mismatch(self, toc_count: int, expected: bool) -> None:
        """目次の話数と検出した話数が違えば取りこぼしが疑われる。"""
        pages = [
            page(3, "扉", "第1話"), page(4, "本編"),
            page(5, "扉", "第2話"), page(6, "本編"),
        ]
        toc = ["第1話", "第2話", "第3話"][:toc_count]
        chapters = cross_check_with_toc(build_chapters(pages), toc)
        assert all(c.count_matches_toc is expected for c in chapters)
