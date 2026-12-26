"""ページ画像の行の間隔から空行を見つける処理（api/novel/blank_lines.py）のテスト。

画像は、1字を黒い四角で表した架空のページを Pillow で描く。
"""

import json
from collections.abc import Sequence
from pathlib import Path

import pytest
from PIL import Image, ImageChops, ImageDraw

from api.novel.blank_lines import boundary_after, find_blank_lines, read_lines
from api.novel.transcribe import BREAK, Block, PageText, insert_blank_lines, transcribe_document
from scripts import measure_transcription as measure

EM = 20
PITCH = 35
MARGIN = 50
LINES = 8
CHARS = 20


def _page(
    lines: Sequence[int], *, indents: Sequence[int] = (), rubies: Sequence[int] = (),
    shift: int = 0, header: bool = False,
) -> Image.Image:
    """縦書きのページ。lines は右の行からの字数で、0 は空行。"""
    page = Image.new("L", (MARGIN * 2 + PITCH * LINES, MARGIN * 2 + EM * CHARS), 255)
    draw = ImageDraw.Draw(page)
    for index, chars in enumerate(lines):
        x = page.width - MARGIN - PITCH * index - EM + shift
        for row in range(1 if index in indents else 0, chars):
            y = MARGIN + EM * row
            draw.rectangle((x + 1, y + 1, x + EM - 2, y + EM - 2), fill=0)
        if index in rubies:
            draw.rectangle((x + EM + 1, MARGIN, x + EM + 8, MARGIN + 60), fill=0)
    if header:  # 上の余白の柱。何行分もの幅がある
        draw.rectangle((60, 15, 200, 25), fill=0)
    return page


FULL = [20] * LINES


class TestReadLines:
    def test_右の行から読み_ルビは本文の行にまとめる(self) -> None:
        page = read_lines(_page([20, 12, 20, 5, 20, 20], rubies=[1, 3]))

        assert page is not None
        assert len(page.lines) == 6
        assert page.pitch == pytest.approx(PITCH, abs=1)
        assert page.lines[0].left > page.lines[1].left
        assert [round(line.extent / EM) for line in page.lines] == [20, 12, 20, 5, 20, 20]

    def test_縦の画が離れた字は_ルビでも本文でも1行に数える(self) -> None:
        page = _page([20, 20, 0, 20, 20, 20, 20])
        draw = ImageDraw.Draw(page)
        right = page.width - MARGIN
        for x in (right + 1, right + 7):  # 右端の行の「い」のようなルビ
            draw.rectangle((x, MARGIN, x + 1, MARGIN + 8), fill=0)
        for x in (2, 14):  # 最後の行が「い」の1字
            left = right - PITCH * 7 - EM + x
            draw.rectangle((left, MARGIN, left + 2, MARGIN + 15), fill=0)

        found = read_lines(page)

        assert found is not None
        assert (len(found.lines), found.slots) == (7, 8)

    def test_柱は行の間を埋めない(self) -> None:
        page = read_lines(_page(FULL, header=True))

        assert page is not None and len(page.lines) == LINES

    def test_横書きは読まない(self) -> None:
        assert read_lines(_page(FULL).transpose(Image.Transpose.ROTATE_90)) is None

    @pytest.mark.parametrize("shade", [0, 60, 200, 255])
    def test_行の無い画像は読まない(self, shade: int) -> None:
        assert read_lines(Image.new("L", (280, 400), shade)) is None

    def test_行の少ないページは_間隔が分からないので読まない(self) -> None:
        assert read_lines(_page([20, 20, 0, 20])) is None

    def test_挿絵のあるページは読まない(self) -> None:
        page = _page(FULL)
        ImageDraw.Draw(page).rectangle((60, 60, 200, 300), fill=0)

        assert read_lines(page) is None


def _darken_left(page: Image.Image, darkest: int) -> Image.Image:
    """左へ行くほど紙が暗くなる（スキャンの濃さのむら・のどの影）。"""
    width = page.width
    shade = Image.new("L", page.size)
    shade.putdata([
        round(255 - (255 - darkest) * (1 - x / width)) for _ in range(page.height) for x in range(width)
    ])
    return ImageChops.darker(page, shade)


class TestDegradedScans:
    """かすれ・傾き・濃さのむらのある画像。迷うページは読まない（誤って区切るより、落とす方が直しやすい）。"""

    @pytest.mark.parametrize("angle", [-2, -1, 1, 2])
    def test_傾いたページは_まっすぐに直してから読む(self, angle: float) -> None:
        page = _page([20, 20, 0, 20, 20, 20, 2, 20]).rotate(angle, fillcolor=255)

        assert find_blank_lines([page]) == [(2,)]

    def test_直せないほど傾いたページは読まない(self) -> None:
        page = _page([20, 20, 0, 20, 20, 20, 2, 20]).rotate(6, fillcolor=255)

        assert find_blank_lines([page]) == [()]

    def test_少しの傾きなら読む(self) -> None:
        page = _page([20, 20, 0, 20, 20, 20, 20, 20]).rotate(0.5, fillcolor=255)

        assert find_blank_lines([page]) == [(2,)]

    @pytest.mark.parametrize("darkest", [120, 215])
    def test_紙に濃さのむらがあっても_ならしてから読む(self, darkest: int) -> None:
        page = _darken_left(_page([20, 20, 0, 20, 20, 20, 20, 20]), darkest)

        assert find_blank_lines([page]) == [(2,)]

    def test_紙が暗すぎて字と見分けられないページは読まない(self) -> None:
        page = _darken_left(_page(FULL), 60)

        assert read_lines(page) is None

    def test_行の間隔が普段の整数倍からずれた列があるページは読まない(self) -> None:
        page = _page(FULL)
        left = page.width - MARGIN - EM + round(PITCH * 0.6)
        ImageDraw.Draw(page).rectangle((left, MARGIN, left + 12, MARGIN + 300), fill=0)

        assert read_lines(page) is None


class TestFindBlankLines:
    def test_行の間が1行分あいた所(self) -> None:
        assert find_blank_lines([_page([20, 20, 0, 20, 20, 20, 20, 20])]) == [(2,)]

    def test_ルビがあっても見つける(self) -> None:
        page = _page([20, 20, 0, 20, 20, 0, 20, 20], rubies=[0, 1, 3, 6])

        assert find_blank_lines([page]) == [(2, 4)]

    def test_短い行は空行ではない(self) -> None:
        assert find_blank_lines([_page([20, 1, 20, 2, 20, 20, 1, 20])]) == [()]

    @pytest.mark.parametrize(("pages", "expected"), [
        ([[0, *[20] * 7], FULL], [(0,), ()]),
        ([[*[20] * 7, 0], FULL], [(7,), ()]),
        ([FULL, [0, *[20] * 7]], [(), (0,)]),
        ([FULL, [*[20] * 7, 0]], [(), (7,)]),
        ([[0, *[20] * 6, 0], FULL], [(0, 6), ()]),
    ])
    def test_ページの端の空行は_組の相手のページと比べる(
        self, pages: list[list[int]], expected: list[tuple[int, ...]]
    ) -> None:
        assert find_blank_lines([_page(lines) for lines in pages]) == expected

    def test_1ページだけなら_端の空行は決めない(self) -> None:
        assert find_blank_lines([_page([0, *[20] * 7])]) == [()]

    def test_作品の終わりなど_何行もあいた端は空行ではない(self) -> None:
        assert find_blank_lines([_page(FULL), _page([20] * 5)]) == [(), ()]

    def test_紙の位置がずれているだけなら空行ではない(self) -> None:
        assert find_blank_lines([_page(FULL, shift=-PITCH), _page(FULL)]) == [(), ()]

    def test_読めないページは空(self) -> None:
        blank = Image.new("L", (280, 400), 255)

        assert find_blank_lines([blank, _page([20, 20, 0, 20, 20, 20, 20, 20])]) == [(), (2,)]


class TestBoundaryAfter:
    def test_字数の合う段落の境目(self) -> None:
        # 20字の行が 2 行と 10 字の行で 1 段落（50字）、次の段落は 40 字
        assert boundary_after([400, 400, 200, 400, 400], 3, [50, 40]) == 1

    def test_字の誤りがあっても近い境目を選ぶ(self) -> None:
        assert boundary_after([400, 400, 200, 400, 400], 3, [52, 39]) == 1

    def test_空行の前後の段落がつながっていれば決めない(self) -> None:
        assert boundary_after([400, 400, 200, 400, 400], 3, [90]) is None
        assert boundary_after([400, 400, 200, 400, 400], 3, [20, 70]) is None

    def test_近い境目が2つあれば決めない(self) -> None:
        assert boundary_after([400, 400, 40, 400, 400], 3, [40, 2, 40]) is None

    def test_文字の無いまとまりは決めない(self) -> None:
        assert boundary_after([400, 400], 1, []) is None
        assert boundary_after([400, 400], 1, [0, 0]) is None


def _body(*texts: str, continues: bool = False) -> PageText:
    return PageText(tuple(Block("body", text) for text in texts), continues)


def _kinds(page: PageText) -> list[str]:
    return [block.kind for block in page.blocks]


MIDDLE = [20, 10, 0, 20, 20, 20, 20, 20]


class TestInsertBlankLines:
    def test_段落の境目に空行を入れる_ルビは字数に数えない(self) -> None:
        text = _body("｜山《" + "や" * 30 + "》" + "あ" * 28 + "。", "い" * 99 + "。")

        assert _kinds(insert_blank_lines([text], [_page(MIDDLE)])[0]) == ["body", BREAK, "body"]

    def test_モデルが空行を返していれば足さない(self) -> None:
        text = PageText((Block("body", "あ" * 30), Block(BREAK, ""), Block("body", "い" * 100)))

        assert insert_blank_lines([text], [_page(MIDDLE)]) == [text]

    def test_見出しの隣には入れない(self) -> None:
        text = PageText((Block("heading", "あ" * 30), Block("body", "い" * 100)))

        assert insert_blank_lines([text], [_page(MIDDLE)]) == [text]

    def test_字数が画像と大きく違えば入れない(self) -> None:
        text = _body("あ" * 10, "い" * 33)

        assert insert_blank_lines([text], [_page(MIDDLE)]) == [text]

    def test_ページの頭と末尾(self) -> None:
        # 行のそろったページ（FULL）が、比べる相手になる
        images = [_page([0, *[20] * 7]), _page(FULL), _page(FULL), _page([*[20] * 7, 0])]
        texts = [_body(char * 139 + "。") for char in "あいうえ"]

        found = [_kinds(page) for page in insert_blank_lines(texts, images)]

        assert found == [[BREAK, "body"], ["body"], ["body"], ["body", BREAK]]

    def test_文の途中のページの端には入れない(self) -> None:
        images = [_page([*[20] * 7, 0]), _page([0, *[20] * 7]), _page(FULL)]
        texts = [_body("あ" * 140), _body("い" * 139 + "。", continues=True), _body("う" * 160)]
        assert find_blank_lines(images) == [(7,), (0,), ()]

        assert insert_blank_lines(texts, images) == texts

    def test_文字の無いページはそのまま(self) -> None:
        text = PageText(())

        assert insert_blank_lines([text], [_page(MIDDLE)]) == [text]


class TestTranscribeDocument:
    def test_見つけた空行がシーンの区切りの候補になる(self) -> None:
        class Fake:
            def transcribe_page(self, image: Image.Image, model: str | None = None) -> PageText:
                return _body("あ" * 29 + "。", "い" * 50 + "。", "う" * 48 + "。")

        doc = transcribe_document([_page(MIDDLE)], "題", Fake())  # type: ignore[arg-type]

        assert [p.break_before for p in doc.chapters[0].paragraphs] == [False, True, False]


class TestMeasure:
    TEXT = ("架空\n山田\n\n　" + "あ" * 28 + "。\n\n　" + "い" * 98 + "。\n\n底本：「架空」\n").encode()

    def _saved(self, tmp_path: Path) -> list[str]:
        source, saved = tmp_path / "a.txt", tmp_path / "run" / "pages-x"
        source.write_bytes(self.TEXT)
        saved.mkdir(parents=True)
        blocks = [{"kind": "body", "text": "あ" * 28 + "。"}, {"kind": "body", "text": "い" * 98 + "。"}]
        (saved / "001.json").write_text(
            json.dumps({"continues_from_previous": False, "blocks": blocks}), encoding="utf-8")
        return ["--text", str(source), "--out", str(tmp_path / "out"), "--pages", str(saved)]

    def test_保存した画像から空行を足して採点する(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
    ) -> None:
        monkeypatch.setattr(measure, "Layout", lambda: measure_layout)
        args = self._saved(tmp_path)
        _page(MIDDLE).save(tmp_path / "run" / "sheet_001.png")

        measure.main(args)
        assert "正解 1 / 起こした数 0 / 一致 0" in capsys.readouterr().out
        measure.main([*args, "--detect-blank-lines"])
        assert "正解 1 / 起こした数 1 / 一致 1" in capsys.readouterr().out

    def test_画像が無ければ止める(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(measure, "Layout", lambda: measure_layout)

        with pytest.raises(SystemExit):
            measure.main([*self._saved(tmp_path), "--detect-blank-lines"])

    def test_採点だけのときに使う(self, tmp_path: Path) -> None:
        args = self._saved(tmp_path)[:4]

        with pytest.raises(SystemExit):
            measure.main([*args, "--font", "x.ttf", "--detect-blank-lines"])


measure_layout = measure.Layout(chars_per_line=CHARS, lines_per_page=LINES, size=EM)
