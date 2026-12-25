"""文字起こしの測定を、PDF の形と、保存した結果だけの採点で行うテスト。

本文は架空の短文。Vertex AI も Chrome も呼ばない（印刷は偽物に差し替える）。
"""

import json
from pathlib import Path

import pytest
from PIL import ImageFont

from api.novel.transcribe import MAX_PAGES_PER_CALL, Block, PageText
from api.tests.pdf_text_fixtures import horizontal_page, make_pdf, vertical_page
from scripts import measure_transcription as measure
from scripts.vertical_typeset import Line

TEXT = (
    "架空の峠\n山田花子\n\n　太郎は峠《とうげ》を越えた。\n「着いた。」\n"
    "　花子は待っていた。\n\n底本：「架空全集」\n"
).encode()
# この組み方では「　太郎は峠を越えた。」「「着いた。」　花子は待っ」「ていた。」の 3 ページになる
LAYOUT = measure.Layout(chars_per_line=6, lines_per_page=2, size=20)


def _body(*texts: str, continues: bool = False) -> PageText:
    return PageText(tuple(Block("body", text) for text in texts), continues)


def _no_api(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(measure, "font_loader", lambda path: ImageFont.load_default)
    monkeypatch.setattr(measure, "PageTranscriber", lambda model: pytest.fail("API を呼ぼうとした"))


class TestScanPdf:
    def test_画像だけの_PDF_を本番の読み込みでページに分ける(self) -> None:
        sample = measure.build_sample(TEXT, ImageFont.load_default, LAYOUT, form="pdf-scan")

        assert sample.pdf is not None and sample.pdf.startswith(b"%PDF")
        assert len(sample.images) == len(sample.truths) == 3

    def test_1_回の上限を超えるページ数でも分けて読む(self) -> None:
        long_text = "架空の峠\n山田花子\n\n" + "　太郎は歩いた。\n" * 60
        sample = measure.build_sample(
            long_text.encode(), ImageFont.load_default, LAYOUT, form="pdf-scan"
        )

        assert len(sample.images) == len(sample.truths) > MAX_PAGES_PER_CALL


class TestVerticalPdf:
    def test_HTML_は見開きごとに右のページから行を並べる(self) -> None:
        pages = [[Line("一頁目")], [Line("二頁目")], [Line("三頁目")]]

        html = measure.vertical_html(pages, LAYOUT, "file:///font.ttf")

        assert "vertical-rl" in html and "file:///font.ttf" in html
        assert html.count('class="sheet') == 2
        first, second = html.index("一頁目"), html.index("二頁目")
        assert first < second < html.index("三頁目")

    def test_HTML_にルビを付け_記号を逃がす(self) -> None:
        html = measure.vertical_html([[Line("<峠>へ", ((1, 2, "とうげ"),))]], LAYOUT, "file:///f")

        assert "&lt;<ruby>峠<rt>とうげ</rt></ruby>&gt;へ" in html

    def test_太さを選べるフォントは_画像の形と同じ太さで印刷する(self) -> None:
        # Pillow は可変フォントを既定の太さ（Noto Serif JP は 200）で描く。Chrome に任せると 400 になる
        html = measure.vertical_html([[Line("峠")]], LAYOUT, "file:///f", weight=200)

        assert 'font-variation-settings: "wght" 200' in html

    def test_太さを選べないフォントは_太さを指定しない(self) -> None:
        assert measure.default_weight(ImageFont.load_default(20)) is None
        assert "wght" not in measure.vertical_html([[Line("峠")]], LAYOUT, "file:///f")

    def test_文字の層があっても_縦書きなら文字起こしに回る(self) -> None:
        columns = ["太郎は峠を越えて歩いた", "花子は峠で待っていた", "次郎も後から来たという"]
        printed = make_pdf([vertical_page(columns)] * 3)

        measure.require_transcription(printed)  # 例外にならない

    def test_文字の層で読める_PDF_は測定にならないので止める(self) -> None:
        lines = ["　太郎は長い峠の道を一人で歩いて越えた。", "　花子は峠の茶屋で待っていた。"]

        with pytest.raises(ValueError, match="文字の層"):
            measure.require_transcription(make_pdf([horizontal_page(lines)]))

    def test_印刷した_PDF_のページが合わなければ止める(self) -> None:
        columns = ["太郎は峠を越えて歩いた", "花子は峠で待っていた", "次郎も後から来たという"]

        with pytest.raises(ValueError, match="ページ"):
            measure.build_sample(
                TEXT, ImageFont.load_default, LAYOUT, form="pdf-vertical",
                print_pages=lambda pages, layout: make_pdf([vertical_page(columns)]),
            )


class TestParagraphBreaks:
    @pytest.fixture()
    def sample(self) -> measure.Sample:
        return measure.load_truth(TEXT, LAYOUT)

    def test_正しく分かれていれば全部一致する(self, sample: measure.Sample) -> None:
        pages = [_body("太郎は峠を越えた。"), _body("「着いた。」", "花子は待っ"),
                 _body("ていた。", continues=True)]

        breaks = measure.score(sample, pages).breaks

        assert (breaks.matched, breaks.expected, breaks.actual) == (2, 2, 2)
        assert breaks.missing == breaks.extra == []

    def test_数が同じでも位置の違いが分かる(self, sample: measure.Sample) -> None:
        # 「花子は」の前の切れ目を落とし、「ていた。」の前に余分に入れた
        pages = [_body("太郎は峠を越えた。"), _body("「着いた。」花子は待っ"), _body("ていた。")]

        result = measure.score(sample, pages)

        assert result.paragraphs == (3, 3)
        assert (result.breaks.matched, result.breaks.expected, result.breaks.actual) == (1, 2, 2)
        assert result.breaks.missing == [(2, "花子は待っていた。")]
        assert result.breaks.extra == [(3, "ていた。")]

    def test_切れ目の前後の字の誤りでは外れにしない(self, sample: measure.Sample) -> None:
        pages = [_body("太郎は峠を越えたのだ"), _body("着いた。」", "化子は待っ"),
                 _body("ていた。", continues=True)]

        assert measure.score(sample, pages).breaks.matched == 2

    def test_起こせないページの切れ目は数えない(self, sample: measure.Sample) -> None:
        pages = [_body("太郎は峠を越えた。"), None, _body("ていた。", continues=True)]

        assert measure.score(sample, pages).breaks.expected == 0


class TestRuby:
    def test_付く字だけ合った数も出す(self) -> None:
        sample = measure.load_truth(TEXT, LAYOUT)
        pages = [_body("太郎は｜峠《とおげ》を越えた。"), None, None]

        result = measure.score(sample, pages)

        assert result.ruby == (0, 1, 1)
        assert result.ruby_bases == 1


class TestRescore:
    @pytest.fixture()
    def source(self, tmp_path: Path) -> Path:
        path = tmp_path / "kaku.txt"
        path.write_bytes(TEXT)
        return path

    def _save(self, directory: Path, number: int, *texts: str) -> None:
        directory.mkdir(exist_ok=True)
        blocks = [{"kind": "body", "text": text} for text in texts]
        answer = {"continues_from_previous": False, "blocks": blocks}
        (directory / f"{number:03d}.json").write_text(json.dumps(answer), encoding="utf-8")

    def test_保存した結果だけで採点する(
        self, source: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        monkeypatch.setattr(measure, "PageTranscriber", lambda model: pytest.fail("API を呼ぼうとした"))
        monkeypatch.setattr(measure, "Layout", lambda: LAYOUT)
        saved, out = tmp_path / "saved", tmp_path / "out"
        self._save(saved, 1, "太郎は峠を越えた。")
        self._save(saved, 2, "「着いた。」", "花子は待っ")
        before = sorted(saved.iterdir())

        # フォントも要らない（画像を組まない）
        measure.main(["--text", str(source), "--out", str(out), "--pages", str(saved)])

        printed = capsys.readouterr().out
        assert "起こせなかったページ: [3]" in printed
        assert "段落の切れ目: 正解 2 / 起こした数 2 / 一致 2" in printed
        assert (out / "report.txt").read_text(encoding="utf-8").strip() in printed
        assert sorted(saved.iterdir()) == before  # 保存した結果の場所には書かない

    def test_組み方の合わない結果は採点しない(self, source: Path, tmp_path: Path) -> None:
        self._save(tmp_path / "saved", 9, "別の作品。")

        with pytest.raises(SystemExit):
            measure.main(["--text", str(source), "--out", str(tmp_path / "out"),
                          "--pages", str(tmp_path / "saved")])

    def test_run_とは一緒に使えない(self, source: Path, tmp_path: Path) -> None:
        self._save(tmp_path / "saved", 1, "太郎は峠を越えた。")

        with pytest.raises(SystemExit):
            measure.main(["--text", str(source), "--out", str(tmp_path / "out"),
                          "--pages", str(tmp_path / "saved"), "--run"])


class TestMainForms:
    def test_PDF_の形でも_run_が無ければ_PDF_と見積もりだけ(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
    ) -> None:
        source = tmp_path / "kaku.txt"
        source.write_bytes(TEXT)
        _no_api(monkeypatch)

        measure.main(["--text", str(source), "--font", "x.ttf", "--out", str(tmp_path / "out"),
                      "--form", "pdf-scan"])

        assert "見積もり" in capsys.readouterr().out
        assert (tmp_path / "out" / "pdf-scan.pdf").exists()


class TestRecordUsage:
    """測定の実績（費用と使用量）を、出力先のファイルに必ず残す（画面だけだと取り落とす）。"""

    def test_appends_one_line_per_run(self, tmp_path):
        UsageMeter, record_usage = measure.UsageMeter, measure.record_usage

        meter = UsageMeter()
        meter.input_tokens, meter.output_tokens, meter.usd = 1000, 500, 0.01
        record_usage(tmp_path, meter, yen_per_usd=160, model="m", form="pdf-vertical", pages=3,
                     at="2026-12-26T01:00:00Z")
        record_usage(tmp_path, meter, yen_per_usd=160, model="m", form="pdf-vertical", pages=3,
                     at="2026-12-26T02:00:00Z")

        lines = (tmp_path / "usage.jsonl").read_text(encoding="utf-8").splitlines()
        assert len(lines) == 2
        first = json.loads(lines[0])
        assert first == {"at": "2026-12-26T01:00:00Z", "model": "m", "form": "pdf-vertical", "pages": 3,
                         "input_tokens": 1000, "output_tokens": 500, "usd": 0.01, "yen": 1.6}


class TestBlankLines:
    """空行（シーンの区切りの候補）を、正解と起こした結果で突き合わせる。"""

    BLANK_TEXT = (
        "架空の峠\n山田花子\n\n　太郎は歩いた。\n　次郎も来た。\n\n　花子は待った。\n\n底本：「架空全集」\n"
    ).encode()
    BLANK_LAYOUT = measure.Layout(chars_per_line=10, lines_per_page=10, size=20)

    def test_空行を起こせば一致する(self) -> None:
        sample = measure.load_truth(self.BLANK_TEXT, self.BLANK_LAYOUT)
        page = PageText((Block("body", "太郎は歩いた。"), Block("body", "次郎も来た。"),
                         Block("break", ""), Block("body", "花子は待った。")), False)

        assert measure.score(sample, [page]).blank_lines == (1, 1, 1)

    def test_空行を落とせば数に出る(self) -> None:
        sample = measure.load_truth(self.BLANK_TEXT, self.BLANK_LAYOUT)
        page = _body("太郎は歩いた。", "次郎も来た。", "花子は待った。")

        result = measure.score(sample, [page])

        assert result.blank_lines == (0, 1, 0)
        assert "空行" in measure.format_score(result)

    def test_違う位置の空行は一致にしない(self) -> None:
        sample = measure.load_truth(self.BLANK_TEXT, self.BLANK_LAYOUT)
        page = PageText((Block("body", "太郎は歩いた。"), Block("break", ""),
                         Block("body", "次郎も来た。"), Block("body", "花子は待った。")), False)

        assert measure.score(sample, [page]).blank_lines == (0, 1, 1)

