"""文字起こしの測定（scripts/measure_transcription.py）のテスト。

本文は架空の短文、モデルは偽物。Vertex AI は呼ばない。
"""

import threading
from pathlib import Path

import pytest
from PIL import Image, ImageFont

from api.annotator import usage
from api.novel.transcribe import Block, PageText, TranscriptionError
from scripts import measure_transcription as measure

TEXT = (
    "架空の峠\n山田花子\n\n　太郎は峠《とうげ》を越えた。\n「着いた。」\n"
    "　花子は待っていた。\n\n底本：「架空全集」\n"
).encode()


@pytest.fixture()
def sample() -> measure.Sample:
    return measure.build_sample(
        TEXT, ImageFont.load_default, measure.Layout(chars_per_line=6, lines_per_page=2, size=20)
    )


class FakeTranscriber:
    """呼ばれた順に答える偽物。例外を渡すと、それを投げる。"""

    def __init__(self, *answers: PageText | Exception) -> None:
        self.answers = list(answers)
        self.calls = 0
        self._lock = threading.Lock()

    def transcribe_page(self, image: Image.Image) -> PageText:
        with self._lock:
            answer = self.answers[self.calls]
            self.calls += 1
        if isinstance(answer, Exception):
            raise answer
        return answer


def _page(text: str) -> PageText:
    return PageText((Block("body", text),))


class TestBuildSample:
    def test_each_page_image_has_its_truth(self, sample: measure.Sample) -> None:
        assert sample.truths == ["　太郎は峠を越えた。", "「着いた。」　花子は待っ", "ていた。"]
        assert len(sample.images) == 3
        # 見開き 1 枚と、余った 1 ページ
        assert len(sample.sheets) == 2


class TestEstimate:
    def test_cost_comes_from_pages_and_characters(self) -> None:
        estimate = measure.estimate("gemini-3.5-flash-lite", pages=10, chars=5000, yen_per_usd=100)

        assert estimate.input_tokens == 10 * measure.INPUT_TOKENS_PER_PAGE
        assert estimate.output_tokens == 5000 + 10 * measure.OUTPUT_OVERHEAD_PER_PAGE
        expected = (estimate.input_tokens * 0.30 + estimate.output_tokens * 2.50) / 1e6 * 100
        assert estimate.yen == pytest.approx(expected)


class TestTranscribePages:
    def test_results_are_kept_and_not_requested_again(
        self, sample: measure.Sample, tmp_path: Path
    ) -> None:
        pages = [_page("一"), _page("二"), _page("三")]
        first = FakeTranscriber(*pages)
        measure.transcribe_pages(sample.images, first, tmp_path, lambda: False, parallel=1)

        again = FakeTranscriber()
        result = measure.transcribe_pages(sample.images, again, tmp_path, lambda: False, parallel=1)

        assert result == pages
        assert (first.calls, again.calls) == (3, 0)

    def test_failed_page_does_not_stop_the_others(
        self, sample: measure.Sample, tmp_path: Path
    ) -> None:
        fake = FakeTranscriber(_page("一"), TranscriptionError("RECITATION"), _page("三"))

        result = measure.transcribe_pages(sample.images, fake, tmp_path, lambda: False, parallel=1)

        assert result == [_page("一"), None, _page("三")]

    def test_stops_sending_when_over_budget(self, sample: measure.Sample, tmp_path: Path) -> None:
        fake = FakeTranscriber(_page("一"))

        result = measure.transcribe_pages(
            sample.images, fake, tmp_path, lambda: fake.calls >= 1, parallel=1
        )

        assert result == [_page("一"), None, None]


class TestScore:
    def test_perfect_transcription(self, sample: measure.Sample) -> None:
        pages = [
            _page("太郎は｜峠《とうげ》を越えた。"),
            PageText((Block("body", "「着いた。」"), Block("body", "花子は待っ"))),
            PageText((Block("body", "ていた。"),), True),
        ]

        score = measure.score(sample, pages)

        assert score.cer == 0
        assert score.ruby == (1, 1, 1)
        assert score.paragraphs == (3, 3)
        assert score.differences == []

    def test_errors_and_missing_pages(self, sample: measure.Sample) -> None:
        score = measure.score(sample, [_page("太郎は｜峠《とおげ》を超えた。"), None, _page("ていた。")])

        # 起こせた 9 + 4 字のうち 1 字の誤り。起こせないページは別に数える
        assert score.cer == pytest.approx(1 / 13)
        assert score.missing_pages == [2]
        assert score.ruby[0] == 0
        assert score.differences == [(1, "越", "超")]


class TestUsageMeter:
    def test_adds_up_the_logged_cost(self) -> None:
        with measure.UsageMeter() as meter:
            usage.logger.info('{"input_tokens": 10, "output_tokens": 5, "thinking_tokens": 2, "cost_usd": 0.5}')
            usage.logger.info('{"input_tokens": 1, "output_tokens": 1, "thinking_tokens": 0, "cost_usd": 0.25}')
        usage.logger.info('{"input_tokens": 9, "output_tokens": 9, "thinking_tokens": 0, "cost_usd": 9}')

        assert (meter.input_tokens, meter.output_tokens, meter.usd) == (11, 8, 0.75)


class TestMain:
    def test_does_not_call_the_api_without_run(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
    ) -> None:
        source = tmp_path / "kaku.txt"
        source.write_bytes(TEXT)
        monkeypatch.setattr(measure, "font_loader", lambda path: ImageFont.load_default)
        monkeypatch.setattr(measure, "PageTranscriber", lambda model: pytest.fail("API を呼ぼうとした"))

        measure.main(["--text", str(source), "--font", "x.ttf", "--out", str(tmp_path / "out")])

        assert "見積もり" in capsys.readouterr().out
        assert list((tmp_path / "out").glob("sheet_*.png"))

    def test_refuses_when_the_estimate_is_over_the_budget(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        source = tmp_path / "kaku.txt"
        source.write_bytes(TEXT)
        monkeypatch.setattr(measure, "font_loader", lambda path: ImageFont.load_default)
        monkeypatch.setattr(measure, "PageTranscriber", lambda model: pytest.fail("API を呼ぼうとした"))

        with pytest.raises(SystemExit):
            measure.main([
                "--text", str(source), "--font", "x.ttf", "--out", str(tmp_path / "out"),
                "--run", "--max-yen", "0.001",
            ])
