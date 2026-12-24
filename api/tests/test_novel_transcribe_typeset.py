"""縦書きの組版（scripts/vertical_typeset.py）のテスト。

フォントは Pillow に同梱のものを使う（日本語のフォントはリポジトリに入れない）。
"""

from PIL import Image, ImageFont

from api.novel.aozora import parse_aozora
from scripts.vertical_typeset import (
    Line,
    draw_page,
    join_spread,
    layout_pages,
    vertical_form,
)


def _paragraphs(body: str) -> list:
    return parse_aozora(f"題\n著者\n\n{body}\n").chapters[0].paragraphs


def _ink_columns(image: Image.Image) -> list[int]:
    """黒い画素のある列。"""
    return [
        x for x in range(image.width)
        if image.crop((x, 0, x + 1, image.height)).getextrema()[0] < 128
    ]


class TestLayoutPages:
    def test_narration_is_indented_and_dialogue_is_not(self) -> None:
        pages = layout_pages(_paragraphs("　太郎は峠に着いた。\n「待とう。」"), 5, 10)

        assert [line.text for line in pages[0]] == ["　太郎は峠", "に着いた。", "「待とう。」"]

    def test_pages_are_filled_line_by_line(self) -> None:
        pages = layout_pages(_paragraphs("「あいうえおかきくけこ"), 4, 2)

        assert [[line.text for line in page] for page in pages] == [["「あいう", "えおかき"], ["くけこ"]]

    def test_scene_break_leaves_an_empty_line(self) -> None:
        pages = layout_pages(_paragraphs("「朝」\n\n「夜」"), 5, 10)

        assert [line.text for line in pages[0]] == ["「朝」", "", "「夜」"]

    def test_ruby_across_lines_is_divided(self) -> None:
        pages = layout_pages(_paragraphs("「あ｜邪智暴虐《じゃちぼうぎゃく》」"), 4, 10)

        assert pages[0][0].rubies == ((2, 4, "じゃちぼ"),)
        assert pages[0][1].rubies == ((0, 2, "うぎゃく"),)

    def test_no_character_is_lost(self) -> None:
        body = "　太郎は、峠《とうげ》に着いた。、。、。" * 7
        paragraphs = _paragraphs(body)

        text = "".join(line.text for page in layout_pages(paragraphs, 6, 3) for line in page)

        assert text == "　" + paragraphs[0].text


class TestVerticalForm:
    def test_bracket_is_turned_clockwise(self) -> None:
        cell = Image.new("L", (20, 20), 0)
        cell.paste(255, (10, 0, 20, 20))  # 右半分

        turned = vertical_form(cell, "「")

        assert turned.getpixel((10, 15)) == 255
        assert turned.getpixel((10, 5)) == 0

    def test_period_moves_to_the_upper_right(self) -> None:
        cell = Image.new("L", (20, 20), 0)
        cell.paste(255, (1, 14, 6, 19))  # 左下

        box = vertical_form(cell, "。").getbbox()

        assert box[0] >= 10 and box[3] <= 10

    def test_kanji_is_kept(self) -> None:
        cell = Image.new("L", (20, 20), 7)

        assert vertical_form(cell, "峠") is cell


class TestDrawPage:
    def test_lines_go_from_right_to_left(self) -> None:
        load = ImageFont.load_default
        one = _ink_columns(draw_page([Line("AAAA")], load, 20, 10, 5))
        two = _ink_columns(draw_page([Line("AAAA"), Line("AAAA")], load, 20, 10, 5))

        assert max(one) == max(two)
        assert min(two) < min(one)

    def test_ruby_is_drawn_to_the_right_of_the_line(self) -> None:
        load = ImageFont.load_default
        plain = _ink_columns(draw_page([Line("AAAA")], load, 20, 10, 5))
        ruby = _ink_columns(draw_page([Line("AAAA", ((0, 2, "bb"),))], load, 20, 10, 5))

        assert max(ruby) > max(plain)

    def test_first_page_is_on_the_right_of_a_spread(self) -> None:
        spread = join_spread(Image.new("L", (10, 20), 200), Image.new("L", (10, 20), 60))

        assert (spread.getpixel((15, 5)), spread.getpixel((5, 5))) == (200, 60)
