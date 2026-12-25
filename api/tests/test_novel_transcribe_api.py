"""小説の画像・PDF を POST /novel/ingest で取り込む入口のテスト。

Drive とモデルは偽物に差し替える。
"""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from api.llm_quota import DailyCallLimiter
from api.main import app, get_drive_downloader, get_llm_limiter, get_novel_transcriber
from api.tests.test_novel_transcribe import (
    LEFT_ANSWER,
    _answer,
    RIGHT_ANSWER,
    ShadeTranscriber,
    _image_bytes,
    _spread,
)

TEST_API_KEY = "test-api-key"


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    files = {"png": _image_bytes(_spread()), "broken": b"x", "txt": "題\n著者\n\n朝。\n".encode()}
    fake = ShadeTranscriber({200: RIGHT_ANSWER, 60: LEFT_ANSWER})
    limiter = DailyCallLimiter(3)
    app.dependency_overrides[get_drive_downloader] = lambda: files.__getitem__
    app.dependency_overrides[get_novel_transcriber] = lambda: fake
    app.dependency_overrides[get_llm_limiter] = lambda: limiter
    test_client = TestClient(app)
    test_client.fake = fake  # type: ignore[attr-defined]
    yield test_client
    app.dependency_overrides.clear()


def _ingest(client: TestClient, file_id: str, filename: str, **extra: object):
    return client.post(
        "/novel/ingest",
        json={"drive_file_id": file_id, "filename": filename, **extra},
        headers={"X-Api-Key": TEST_API_KEY},
    )


class TestIngestEndpoint:
    def test_image_is_transcribed_into_paragraphs(self, client: TestClient) -> None:
        response = _ingest(client, "png", "架空の峠.png")

        assert response.status_code == 200
        assert response.json()["title"] == "架空の峠"
        assert response.json()["paragraph_count"] == 2

    def test_each_page_counts_toward_the_daily_limit(self, client: TestClient) -> None:
        # 上限は 3。見開き 1 枚で 2 回分を使う
        assert _ingest(client, "png", "a.png").status_code == 200
        assert _ingest(client, "png", "a.png").status_code == 429

    def test_名簿を受け取って似た字を寄せる(self, client: TestClient) -> None:
        right = _answer(("body", "己之助は｜峠《とうげ》を"))
        app.dependency_overrides[get_novel_transcriber] = lambda: ShadeTranscriber(
            {200: right, 60: LEFT_ANSWER}
        )

        response = _ingest(client, "png", "a.png", characters=["巳之助"])

        assert response.status_code == 200
        paragraph = response.json()["chapters"][0]["paragraphs"][0]
        assert paragraph["text"] == "巳之助は峠を越えた。"

    def test_txt_does_not_count(self, client: TestClient) -> None:
        assert [_ingest(client, "txt", "a.txt").status_code for _ in range(5)] == [200] * 5

    def test_broken_file_is_400(self, client: TestClient) -> None:
        assert _ingest(client, "broken", "a.pdf").status_code == 400

    def test_failed_transcription_is_502(self, client: TestClient) -> None:
        app.dependency_overrides[get_novel_transcriber] = lambda: ShadeTranscriber({200: None})

        response = _ingest(client, "png", "a.png")

        assert response.status_code == 502
        assert "1 枚目" in response.json()["detail"]


def _blank_pdf(pages: int) -> bytes:
    import io

    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument.new()
    for _ in range(pages):
        pdf.new_page(595, 842)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


class TestSourcePages:
    """GAS が PDF を page_range で分けて呼ぶために、PDF の全ページ数を返す。"""

    def test_pdf_returns_the_total_page_count(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("API_KEY", TEST_API_KEY)
        files = {"pdf": _blank_pdf(3)}
        app.dependency_overrides[get_drive_downloader] = lambda: files.__getitem__
        app.dependency_overrides[get_novel_transcriber] = lambda: ShadeTranscriber({200: RIGHT_ANSWER})
        app.dependency_overrides[get_llm_limiter] = lambda: DailyCallLimiter(10)
        try:
            response = _ingest(TestClient(app), "pdf", "a.pdf", page_range=[1, 2])
        finally:
            app.dependency_overrides.clear()

        assert response.status_code == 200
        assert response.json()["source_pages"] == 3

    def test_image_and_txt_have_no_page_count(self, client: TestClient) -> None:
        assert _ingest(client, "png", "a.png").json()["source_pages"] is None
        assert _ingest(client, "txt", "a.txt").json()["source_pages"] is None


class TestModelPerWork:
    """作品ごとのモデルを、小説の文字起こし（画像を見る AI）にも効かせる。"""

    def test_transcription_uses_the_work_model(self, client: TestClient) -> None:
        response = _ingest(client, "png", "a.png", model="gemini-3.8-flash")

        assert response.status_code == 200
        assert client.fake.models == ["gemini-3.8-flash", "gemini-3.8-flash"]  # type: ignore[attr-defined]

    def test_without_model_uses_the_default(self, client: TestClient) -> None:
        _ingest(client, "png", "a.png")

        assert client.fake.models == [None, None]  # type: ignore[attr-defined]

    def test_unknown_model_is_400_before_any_call(self, client: TestClient) -> None:
        response = _ingest(client, "png", "a.png", model="some-unknown-model")

        assert response.status_code == 400
        assert client.fake.models == []  # type: ignore[attr-defined]
        # 上限（3 回）を使っていない
        assert _ingest(client, "png", "a.png").status_code == 200
