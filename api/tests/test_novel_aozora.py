"""青空文庫の形の TXT を、章と段落に分ける処理のテスト。

文章は、このテストのために書いた架空の短文（実在の作品の本文は使わない）。
"""

from api.novel.aozora import decode_text, parse_aozora

SAMPLE = """\
架空の峠
山田花子

-------------------------------------------------------
【テキスト中に現れる記号について】

《》：ルビ
（例）峠《とうげ》
-------------------------------------------------------

［＃３字下げ］一［＃「一」は中見出し］

　太郎は峠《とうげ》の茶屋に着いた。霧の｜白い道《しろいみち》が続いている。
「ここで待とう。」
（本当に来るのだろうか）

　夜が明けた。

［＃改ページ］
［＃３字下げ］二［＃「二」は中見出し］

　次郎が来た。
「待たせたな。」
［＃地から１字上げ］（終わり）



底本：「架空全集」架空書房
　　　2000（平成12）年1月1日初版発行
入力：誰か
"""


class TestParseAozora:
    def test_title_and_author_come_from_the_first_two_lines(self) -> None:
        doc = parse_aozora(SAMPLE)

        assert doc.title == "架空の峠"
        assert doc.author == "山田花子"

    def test_legend_and_colophon_are_not_paragraphs(self) -> None:
        doc = parse_aozora(SAMPLE)
        texts = [p.text for chapter in doc.chapters for p in chapter.paragraphs]

        assert not any("記号について" in text for text in texts)
        assert not any("底本" in text for text in texts)
        assert doc.colophon.startswith("底本：「架空全集」")

    def test_headings_split_chapters(self) -> None:
        doc = parse_aozora(SAMPLE)

        assert [chapter.title for chapter in doc.chapters] == ["一", "二"]
        assert [p.number for p in doc.chapters[0].paragraphs] == [1, 2, 3, 4]

    def test_ruby_is_removed_from_text_and_kept_as_reading(self) -> None:
        first = parse_aozora(SAMPLE).chapters[0].paragraphs[0]

        assert first.text == "太郎は峠の茶屋に着いた。霧の白い道が続いている。"
        assert [(r.base, r.reading) for r in first.rubies] == [
            ("峠", "とうげ"), ("白い道", "しろいみち"),
        ]
        # 読みの位置は、ルビを外した本文の中の位置
        ruby = first.rubies[1]
        assert first.text[ruby.start:ruby.start + len(ruby.base)] == "白い道"

    def test_kinds_are_set_by_rules(self) -> None:
        paragraphs = parse_aozora(SAMPLE).chapters[0].paragraphs

        assert [p.kind for p in paragraphs] == ["地の文", "会話", "心の声", "地の文"]

    def test_blank_lines_and_page_breaks_mark_scene_break_candidates(self) -> None:
        doc = parse_aozora(SAMPLE)
        first, second = doc.chapters

        assert [p.break_before for p in first.paragraphs] == [False, False, False, True]
        assert second.paragraphs[0].break_before is False  # 章の頭は章の区切りで足りる

    def test_layout_notes_are_removed(self) -> None:
        last = parse_aozora(SAMPLE).chapters[1].paragraphs[-1]

        assert last.text == "（終わり）"
        assert last.kind == "地の文"  # 字下げの注記の付いた括弧書きは心の声にしない

    def test_without_headings_the_whole_text_is_one_chapter(self) -> None:
        text = "架空の話\n誰か\n\n　ある日のこと。\n「はい。」\n"
        doc = parse_aozora(text)

        assert len(doc.chapters) == 1
        assert doc.chapters[0].title == "架空の話"
        assert len(doc.chapters[0].paragraphs) == 2

    def test_gaiji_with_unicode_is_replaced_by_the_character(self) -> None:
        text = "題\n著者\n\n　※［＃「木＋世」、U+67BB、1-2-3］の木。\n"
        paragraph = parse_aozora(text).chapters[0].paragraphs[0]

        assert paragraph.text == "\u67bbの木。"

    def test_gaiji_without_unicode_becomes_a_placeholder(self) -> None:
        text = "題\n著者\n\n　※［＃「木＋世」、第3水準1-85-1］の木。\n"
        paragraph = parse_aozora(text).chapters[0].paragraphs[0]

        assert paragraph.text == "〓の木。"


class TestParagraphId:
    def test_same_text_gives_same_ids(self) -> None:
        ids = lambda: [p.paragraph_id for c in parse_aozora(SAMPLE).chapters for p in c.paragraphs]  # noqa: E731

        assert ids() == ids()
        assert len(set(ids())) == len(ids())

    def test_repeated_paragraphs_get_distinct_ids(self) -> None:
        text = "題\n著者\n\n「はい。」\n「はい。」\n"
        paragraphs = parse_aozora(text).chapters[0].paragraphs

        assert paragraphs[0].paragraph_id != paragraphs[1].paragraph_id

    def test_editing_one_paragraph_keeps_the_other_ids(self) -> None:
        before = parse_aozora(SAMPLE).chapters[0].paragraphs
        after = parse_aozora(SAMPLE.replace("夜が明けた。", "朝になった。")).chapters[0].paragraphs

        assert [p.paragraph_id for p in before[:3]] == [p.paragraph_id for p in after[:3]]
        assert before[3].paragraph_id != after[3].paragraph_id


class TestDecodeText:
    def test_shift_jis_is_read(self) -> None:
        assert decode_text("峠の茶屋".encode("cp932")) == "峠の茶屋"

    def test_utf8_with_bom_is_read(self) -> None:
        assert decode_text("\ufeff峠".encode("utf-8")) == "峠"

    def test_crlf_becomes_lf(self) -> None:
        assert decode_text("一\r\n二".encode("cp932")) == "一\n二"


class TestConsecutiveRuby:
    """ルビが続くとき、後のルビの付く字を、前のルビの付く字まで広げない。"""

    def _rubies(self, line: str) -> list[tuple[str, str, int]]:
        doc = parse_aozora(f"架空の峠\n山田花子\n\n{line}\n")
        paragraph = doc.chapters[0].paragraphs[0]
        return [(r.base, r.reading, r.start) for r in paragraph.rubies]

    def test_漢字が続いても_後のルビは前のルビの後ろの字だけに付く(self) -> None:
        assert self._rubies("　太郎は眼鏡《めがね》越《ご》しに見た。") == [
            ("眼鏡", "めがね", 3), ("越", "ご", 5)]

    def test_二つ目の熟語にも別に付く(self) -> None:
        assert self._rubies("「一寸《ちょっと》挨拶《あいさつ》してください。」") == [
            ("一寸", "ちょっと", 1), ("挨拶", "あいさつ", 3)]

    def test_縦棒で始めたルビの後も同じ(self) -> None:
        assert self._rubies("　｜太郎《たろう》峠《とうげ》を越えた。") == [
            ("太郎", "たろう", 0), ("峠", "とうげ", 2)]
