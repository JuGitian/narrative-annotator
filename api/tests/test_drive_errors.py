"""Drive の読み取り失敗を、原因の分かる応答にするテスト。

サービスアカウントに共有されていない PDF を指定すると Drive は 404 を
返す。これが素の 500 Internal Server Error になると、GAS 側には
「API エラー (500)」しか出ず、利用者は原因にたどり着けない。

全エンドポイントで 404 + 対処の書かれた日本語メッセージを返す。
"""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from api.main import app, get_drive_downloader

TEST_API_KEY = "drive-error-key"

TAXONOMY = {
    "version": "t1",
    "categories": [{"domain": "存在", "mid": "到来", "subs": ["初出"]}],
}


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)

    def missing(file_id: str) -> bytes:
        raise FileNotFoundError(f"drive file not found: {file_id}")

    app.dependency_overrides[get_drive_downloader] = lambda: missing
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def _headers() -> dict:
    return {"X-Api-Key": TEST_API_KEY}


class TestMissingFileIsReportedClearly:
    def test_extract_structure_returns_404(self, client: TestClient) -> None:
        response = client.post(
            "/extract-structure",
            headers=_headers(),
            json={"drive_file_id": "missing-id", "page_range": [1, 2]},
        )
        assert response.status_code == 404

    def test_annotate_returns_404(self, client: TestClient) -> None:
        response = client.post(
            "/annotate",
            headers=_headers(),
            json={
                "drive_file_id": "missing-id",
                "taxonomy": TAXONOMY,
                "pages": [
                    {
                        "page": 1,
                        "panels": [
                            {"panel_id": "p001-aaaa", "koma": 1,
                             "bbox": [0, 0, 0.5, 0.5]}
                        ],
                    }
                ],
            },
        )
        assert response.status_code == 404

    def test_page_images_returns_404(self, client: TestClient) -> None:
        response = client.post(
            "/page-images",
            headers=_headers(),
            json={"drive_file_id": "missing-id", "page_range": [1, 2]},
        )
        assert response.status_code == 404

    def test_detect_returns_404(self, client: TestClient) -> None:
        response = client.post(
            "/detect",
            headers=_headers(),
            json={"drive_file_id": "missing-id", "page_range": [1, 2]},
        )
        assert response.status_code == 404

    @pytest.mark.parametrize(
        "path,payload",
        [
            ("/extract-structure", {"drive_file_id": "x", "page_range": [1, 2]}),
            ("/page-images", {"drive_file_id": "x", "page_range": [1, 2]}),
            ("/detect", {"drive_file_id": "x", "page_range": [1, 2]}),
        ],
    )
    def test_message_tells_the_user_what_to_do(
        self, client: TestClient, path: str, payload: dict
    ) -> None:
        """共有し忘れが原因なので、共有の指示を必ず含める。"""
        detail = client.post(path, headers=_headers(), json=payload).json()["detail"]
        assert "共有" in detail
        assert "x" in detail


class TestServiceAccount:
    """共有先を利用者に伝えるため、実行中のサービスアカウントを返す。"""

    def test_returns_the_running_service_account(self, client: TestClient) -> None:
        response = client.get("/service-account", headers=_headers())
        assert response.status_code == 200
        assert "email" in response.json()

    def test_requires_the_api_key(self, client: TestClient) -> None:
        assert client.get("/service-account").status_code == 401


class TestServiceAccountEmailResolution:
    """`default` は Compute 認証情報の別名で、共有先として使えない。"""

    def test_alias_is_not_returned_as_an_email(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from api import main

        monkeypatch.delenv("SERVICE_ACCOUNT_EMAIL", raising=False)
        monkeypatch.setattr(main, "_metadata_service_account_email", lambda: "")

        class FakeCredentials:
            service_account_email = "default"

        monkeypatch.setattr(
            main, "_default_credentials", lambda: FakeCredentials()
        )
        assert main.service_account_email() == ""

    def test_metadata_server_wins_over_the_alias(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from api import main

        monkeypatch.delenv("SERVICE_ACCOUNT_EMAIL", raising=False)
        monkeypatch.setattr(
            main, "_metadata_service_account_email",
            lambda: "svc@example.iam.gserviceaccount.com",
        )
        assert main.service_account_email() == "svc@example.iam.gserviceaccount.com"

    def test_environment_variable_takes_precedence(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from api import main

        monkeypatch.setenv("SERVICE_ACCOUNT_EMAIL", "pinned@example.com")
        assert main.service_account_email() == "pinned@example.com"
