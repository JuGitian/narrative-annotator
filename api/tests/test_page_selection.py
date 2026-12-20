"""必要なページだけをレンダリングすることのテスト。

範囲（page_range）だけで指定すると、離れたページを数枚欲しいときに
その間の全ページを描いてしまう。実際に p10 と p208 が欲しいだけで
199ページ分を描き、Cloud Run のレスポンス上限（32MiB）とメモリ上限
（2GiB）の両方を超えて 500 / 503 になった。

ページ番号を明示して渡せるようにし、それだけを描く。
"""

import io
from collections.abc import Iterator

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient

from api.main import app, get_drive_downloader
from api.pdf_split import render_pdf_pages

TEST_API_KEY = "page-selection-key"


def _make_pdf(page_count: int) -> bytes:
    pdf = pdfium.PdfDocument.new()
    for _ in range(page_count):
        pdf.new_page(595, 842)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


class TestRenderOnlyRequestedPages:
    def test_renders_exactly_the_listed_pages(self) -> None:
        rendered = list(render_pdf_pages(
            _make_pdf(10), pages=[2, 7], target_long_edge=200
        ))
        assert [page.page_number for page in rendered] == [2, 7]

    def test_skips_the_pages_in_between(self) -> None:
        """離れたページを指定しても間を描かない（これが 500 の原因だった）。"""
        rendered = list(render_pdf_pages(
            _make_pdf(50), pages=[1, 50], target_long_edge=200
        ))
        assert len(rendered) == 2

    def test_returns_pages_in_ascending_order(self) -> None:
        rendered = list(render_pdf_pages(
            _make_pdf(10), pages=[7, 2, 4], target_long_edge=200
        ))
        assert [page.page_number for page in rendered] == [2, 4, 7]

    def test_ignores_duplicates(self) -> None:
        rendered = list(render_pdf_pages(
            _make_pdf(10), pages=[3, 3, 3], target_long_edge=200
        ))
        assert [page.page_number for page in rendered] == [3]

    def test_ignores_pages_beyond_the_document(self) -> None:
        rendered = list(render_pdf_pages(
            _make_pdf(3), pages=[2, 99], target_long_edge=200
        ))
        assert [page.page_number for page in rendered] == [2]

    def test_rejects_non_positive_pages(self) -> None:
        with pytest.raises(ValueError, match="pages"):
            list(render_pdf_pages(_make_pdf(3), pages=[0], target_long_edge=200))

    def test_page_range_still_works(self) -> None:
        rendered = list(render_pdf_pages(
            _make_pdf(5), page_range=(2, 4), target_long_edge=200
        ))
        assert [page.page_number for page in rendered] == [2, 3, 4]


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    app.dependency_overrides[get_drive_downloader] = lambda: (
        lambda file_id: _make_pdf(40)
    )
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


class TestPageImagesEndpoint:
    def test_returns_only_the_requested_pages(self, client: TestClient) -> None:
        response = client.post(
            "/page-images",
            headers={"X-Api-Key": TEST_API_KEY},
            json={"drive_file_id": "x", "pages": [3, 40]},
        )
        assert response.status_code == 200
        assert [page["page"] for page in response.json()["pages"]] == [3, 40]

    def test_rejects_too_many_pages_at_once(self, client: TestClient) -> None:
        """1回で多く要求すると応答が上限を超える。呼ぶ前に弾く。"""
        response = client.post(
            "/page-images",
            headers={"X-Api-Key": TEST_API_KEY},
            json={"drive_file_id": "x", "pages": list(range(1, 60))},
        )
        assert response.status_code == 422

    def test_range_is_also_capped(self, client: TestClient) -> None:
        response = client.post(
            "/page-images",
            headers={"X-Api-Key": TEST_API_KEY},
            json={"drive_file_id": "x", "page_range": [1, 40]},
        )
        assert response.status_code == 422

    def test_requires_pages_or_range(self, client: TestClient) -> None:
        """全ページを黙って返すと上限を超えるので、指定を必須にする。"""
        response = client.post(
            "/page-images",
            headers={"X-Api-Key": TEST_API_KEY},
            json={"drive_file_id": "x"},
        )
        assert response.status_code == 422
