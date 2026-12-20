"""POST /extract-structure のテスト。

作品ファイルのページを走査し、ページ種別・話タイトル・話構成を返す。
シートはこれを使って検出時に話ごとのタイトルを自動で割り当てる。
"""

import io
from collections.abc import Iterator

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient

from api.main import app, get_drive_downloader, get_structure_reader

TEST_API_KEY = "test-api-key"


def _make_pdf(page_count: int) -> bytes:
    pdf = pdfium.PdfDocument.new()
    for _ in range(page_count):
        pdf.new_page(595, 842)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


class FakeStructureReader:
    """p1=表紙 / p2=目次 / p3=扉 / 残りを本編として返すフェイク。"""

    model_id = "fake/v1"

    def __init__(self) -> None:
        self.calls: list[list[int]] = []

    def read_pages(self, pages):
        self.calls.append([page["page"] for page in pages])
        entries = []
        for page in pages:
            number = page["page"]
            if number == 1:
                entries.append({"page": number, "page_type": "表紙",
                                "chapter_title": "", "confidence": 0.9})
            elif number == 2:
                entries.append({"page": number, "page_type": "目次",
                                "chapter_title": "", "confidence": 0.9,
                                "toc_titles": ["第1話 研修医の夜"]})
            elif number == 3:
                entries.append({"page": number, "page_type": "扉",
                                "chapter_title": "第1話 研修医の夜",
                                "confidence": 0.8})
            else:
                entries.append({"page": number, "page_type": "本編",
                                "chapter_title": "", "confidence": 0.9})
        return entries


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    app.dependency_overrides[get_structure_reader] = lambda: FakeStructureReader()
    app.dependency_overrides[get_drive_downloader] = lambda: (
        lambda file_id: _make_pdf(5)
    )
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def _payload(**overrides) -> dict:
    payload = {"drive_file_id": "1AbC_dummy", "page_range": [1, 5]}
    payload.update(overrides)
    return payload


class TestExtractStructure:
    def test_requires_api_key(self, client: TestClient) -> None:
        assert client.post(
            "/extract-structure", json=_payload()
        ).status_code == 401

    def test_returns_page_types(self, client: TestClient) -> None:
        response = client.post(
            "/extract-structure", json=_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        pages = {p["page"]: p["page_type"] for p in response.json()["pages"]}
        assert pages == {1: "表紙", 2: "目次", 3: "扉", 4: "本編", 5: "本編"}

    def test_builds_chapters_from_title_pages(self, client: TestClient) -> None:
        response = client.post(
            "/extract-structure", json=_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        chapters = response.json()["chapters"]
        assert len(chapters) == 1
        assert chapters[0]["title"] == "第1話 研修医の夜"
        assert chapters[0]["start_page"] == 3
        assert chapters[0]["end_page"] == 5

    def test_cross_checks_with_the_table_of_contents(
        self, client: TestClient
    ) -> None:
        """目次と一致した話は確信度が上がる。"""
        response = client.post(
            "/extract-structure", json=_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        chapter = response.json()["chapters"][0]
        assert chapter["toc_matched"] is True
        assert chapter["confidence"] == 1.0

    def test_returns_toc_titles(self, client: TestClient) -> None:
        response = client.post(
            "/extract-structure", json=_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.json()["toc_titles"] == ["第1話 研修医の夜"]

    def test_page_range_can_be_omitted(self, client: TestClient) -> None:
        """省略時は全ページを走査する。"""
        response = client.post(
            "/extract-structure", json={"drive_file_id": "x"},
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert len(response.json()["pages"]) == 5

    def test_pages_are_read_in_small_chunks(
        self, client: TestClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """一度に多くのページを渡すと応答が途中で切れるため、分割して読む。

        全ページを1回の呼び出しに詰め込むと、モデルが最後まで報告できず
        話の取りこぼしが起きる（実際に209ページで4話しか返らなかった）。
        """
        reader = FakeStructureReader()
        app.dependency_overrides[get_structure_reader] = lambda: reader
        app.dependency_overrides[get_drive_downloader] = lambda: (
            lambda file_id: _make_pdf(25)
        )

        response = client.post(
            "/extract-structure",
            json={"drive_file_id": "x", "page_range": [1, 25]},
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        # 1回の呼び出しに載せるページ数に上限があること
        assert all(len(call) <= 10 for call in reader.calls)
        assert len(reader.calls) >= 3
        # 分割しても全ページが漏れなく読まれること
        read_pages = [page for call in reader.calls for page in call]
        assert read_pages == list(range(1, 26))
        assert len(response.json()["pages"]) == 25

    def test_reports_the_model_used(self, client: TestClient) -> None:
        response = client.post(
            "/extract-structure", json=_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.json()["model"] == "fake/v1"
