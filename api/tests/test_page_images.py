"""POST /page-images のテスト。

検出をやり直さずにページ画像だけを取り直す経路。検出済みなのに
画像が保存されていない（保存先フォルダ未設定など）ときの修復に使う。
コマ検出を伴わないため速い。
"""

import base64
import io
from collections.abc import Iterator

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient

from api.main import app, get_drive_downloader

TEST_API_KEY = "test-api-key"


def _make_pdf(page_count: int) -> bytes:
    pdf = pdfium.PdfDocument.new()
    for _ in range(page_count):
        pdf.new_page(595, 842)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    app.dependency_overrides[get_drive_downloader] = lambda: (
        lambda file_id: _make_pdf(5)
    )
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


class TestPageImages:
    def test_requires_api_key(self, client: TestClient) -> None:
        assert client.post(
            "/page-images", json={"drive_file_id": "x", "page_range": [1, 2]}
        ).status_code == 401

    def test_returns_jpeg_for_each_page(self, client: TestClient) -> None:
        response = client.post(
            "/page-images",
            json={"drive_file_id": "x", "page_range": [2, 4]},
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        pages = response.json()["pages"]
        assert [p["page"] for p in pages] == [2, 3, 4]
        for page in pages:
            image = base64.b64decode(page["image_base64"])
            assert image[:3] == b"\xff\xd8\xff"
            assert page["image_mime"] == "image/jpeg"

    def test_does_not_run_panel_detection(self, client: TestClient) -> None:
        """検出は行わない（コマ情報は返らない）。速さがこの経路の価値。"""
        response = client.post(
            "/page-images",
            json={"drive_file_id": "x", "page_range": [1, 1]},
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert "panels" not in response.json()["pages"][0]

    def test_invalid_page_range_is_422(self, client: TestClient) -> None:
        assert client.post(
            "/page-images",
            json={"drive_file_id": "x", "page_range": [3, 1]},
            headers={"X-Api-Key": TEST_API_KEY},
        ).status_code == 422
