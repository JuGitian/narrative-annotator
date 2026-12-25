"""小説の取り込み（形式の振り分けと POST /novel/ingest）のテスト。

本文は架空の短文。Drive は依存性注入で偽物に差し替える。
"""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from api.main import app, get_drive_downloader
from api.novel.ingest import UnsupportedNovelFormat, document_to_dict, ingest_bytes

TEST_API_KEY = "test-api-key"
TEXT = "架空の峠\n山田花子\n\n　太郎は峠《とうげ》に着いた。\n「待とう。」\n\n底本：「架空全集」\n"


class TestIngestBytes:
    def test_txt_is_read_as_aozora(self) -> None:
        doc = ingest_bytes(TEXT.encode("cp932"), "kaku.txt")

        assert doc.title == "架空の峠"
        assert len(doc.chapters[0].paragraphs) == 2

    def test_format_is_decided_by_the_extension_case_insensitively(self) -> None:
        assert ingest_bytes(TEXT.encode("utf-8"), "KAKU.TXT").author == "山田花子"

    @pytest.mark.parametrize("name", ["kaku.epub", "kaku.pdf", "kaku.png", "kaku"])
    def test_not_yet_supported_formats_raise(self, name: str) -> None:
        with pytest.raises(UnsupportedNovelFormat):
            ingest_bytes(b"x", name)


class TestDocumentToDict:
    def test_paragraphs_carry_id_kind_and_ruby(self) -> None:
        data = document_to_dict(ingest_bytes(TEXT.encode("utf-8"), "kaku.txt"))

        assert data["title"] == "架空の峠"
        assert data["colophon"].startswith("底本：")
        assert data["paragraph_count"] == 2
        first = data["chapters"][0]["paragraphs"][0]
        assert first["text"] == "太郎は峠に着いた。"
        assert first["kind"] == "地の文"
        assert first["rubies"] == [{"base": "峠", "reading": "とうげ", "start": 3}]
        assert first["paragraph_id"].startswith("t")
        assert first["break_before"] is False


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    files = {"txt-id": TEXT.encode("cp932")}

    def download(file_id: str) -> bytes:
        if file_id not in files:
            raise FileNotFoundError(file_id)
        return files[file_id]

    app.dependency_overrides[get_drive_downloader] = lambda: download
    yield TestClient(app)
    app.dependency_overrides.clear()


class TestIngestEndpoint:
    def test_returns_the_document(self, client: TestClient) -> None:
        response = client.post(
            "/novel/ingest",
            json={"drive_file_id": "txt-id", "filename": "kaku.txt"},
            headers={"X-Api-Key": TEST_API_KEY},
        )

        assert response.status_code == 200
        body = response.json()
        assert body["title"] == "架空の峠"
        assert body["chapters"][0]["paragraphs"][1]["kind"] == "会話"

    def test_requires_the_api_key(self, client: TestClient) -> None:
        response = client.post("/novel/ingest", json={"drive_file_id": "txt-id", "filename": "a.txt"})

        assert response.status_code == 401

    def test_unsupported_format_is_415_with_a_message(self, client: TestClient) -> None:
        response = client.post(
            "/novel/ingest",
            json={"drive_file_id": "txt-id", "filename": "kaku.epub"},
            headers={"X-Api-Key": TEST_API_KEY},
        )

        assert response.status_code == 415
        assert "epub" in response.json()["detail"].lower()

    def test_missing_file_is_404(self, client: TestClient) -> None:
        response = client.post(
            "/novel/ingest",
            json={"drive_file_id": "nothing", "filename": "kaku.txt"},
            headers={"X-Api-Key": TEST_API_KEY},
        )

        assert response.status_code == 404


def test_分けて呼ばない形式では_つなぐための情報を返さない() -> None:
    assert "part" not in document_to_dict(ingest_bytes(TEXT.encode("utf-8"), "kaku.txt"))
