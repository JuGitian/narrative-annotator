"""FastAPI エンドポイントのテスト。

API 契約（docs/IMPLEMENTATION_PLAN.md §2）:
- POST /detect: X-Api-Key 認証必須。正規化 bbox・読み順・被覆率を返す
- GET /health: ウォームアップ用。認証不要
YOLO 推論と Drive ダウンロードは依存性注入でフェイクに差し替える。
"""

import io
from collections.abc import Iterator

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient

from api.detector import DetectedPanel
from api.main import app, get_detector, get_drive_downloader, get_drive_uploader

TEST_API_KEY = "test-api-key"

# フェイク検出器が返すパネル（2x2 グリッドの右上・左上）
FAKE_PANELS = [
    DetectedPanel(bbox=(0.5, 0.0, 0.5, 0.5), conf=0.94),
    DetectedPanel(bbox=(0.0, 0.0, 0.5, 0.5), conf=0.88),
]


def _make_pdf(page_count: int) -> bytes:
    pdf = pdfium.PdfDocument.new()
    for _ in range(page_count):
        pdf.new_page(595, 842)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


class FakeDetector:
    """常に FAKE_PANELS を返す検出器。"""

    def detect(self, image: object) -> list[DetectedPanel]:
        return list(FAKE_PANELS)


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    app.dependency_overrides[get_detector] = lambda: FakeDetector()
    app.dependency_overrides[get_drive_downloader] = lambda: (
        lambda file_id: _make_pdf(2)
    )
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def _detect_payload(**overrides: object) -> dict:
    payload: dict = {
        "drive_file_id": "1AbC_dummy",
        "page_range": [1, 2],
        "is_spread": False,
        "volume": "1巻",
        "title": "第1話 研修医",
    }
    payload.update(overrides)
    return payload


class TestHealth:
    def test_health_needs_no_auth(self, client: TestClient) -> None:
        response = client.get("/health")
        assert response.status_code == 200
        assert response.json() == {"status": "ok"}


class TestDetectAuth:
    def test_missing_api_key_is_401(self, client: TestClient) -> None:
        response = client.post("/detect", json=_detect_payload())
        assert response.status_code == 401

    def test_wrong_api_key_is_401(self, client: TestClient) -> None:
        response = client.post(
            "/detect",
            json=_detect_payload(),
            headers={"X-Api-Key": "wrong-key"},
        )
        assert response.status_code == 401

    def test_unconfigured_server_rejects_all(
        self, client: TestClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """API_KEY 未設定のサーバーは認証を素通しにせず 500 で拒否する。"""
        monkeypatch.delenv("API_KEY")
        response = client.post(
            "/detect",
            json=_detect_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 500


class TestDetect:
    def test_returns_contract_shape(self, client: TestClient) -> None:
        response = client.post(
            "/detect",
            json=_detect_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        body = response.json()
        assert body["model"]
        assert body["dataset"] == "Manga109-s"
        assert len(body["pages"]) == 2

        page = body["pages"][0]
        assert page["page"] == 1
        assert page["width"] > 0
        assert page["height"] > 0
        assert page["coverage"] == pytest.approx(0.5)
        assert len(page["panels"]) == 2

    def test_panels_ordered_right_to_left(self, client: TestClient) -> None:
        """読み順が推定され、order は1始まりで右上のコマが先になる。"""
        response = client.post(
            "/detect",
            json=_detect_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        panels = response.json()["pages"][0]["panels"]
        assert [p["order"] for p in panels] == [1, 2]
        # 右上（x=0.5）が order 1
        assert panels[0]["bbox"] == [0.5, 0.0, 0.5, 0.5]
        assert panels[1]["bbox"] == [0.0, 0.0, 0.5, 0.5]

    def test_page_range_limits_pages(self, client: TestClient) -> None:
        response = client.post(
            "/detect",
            json=_detect_payload(page_range=[2, 2]),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        pages = response.json()["pages"]
        assert [p["page"] for p in pages] == [2]

    def test_invalid_page_range_is_422(self, client: TestClient) -> None:
        response = client.post(
            "/detect",
            json=_detect_payload(page_range=[3, 1]),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 422


class TestDriveErrors:
    """Drive 起因の失敗は 500 ではなく原因が分かる 4xx で返す。"""

    def test_missing_file_returns_404_with_hint(self, client: TestClient) -> None:
        def raise_not_found(file_id: str) -> bytes:
            raise FileNotFoundError(f"file not found: {file_id}")

        app.dependency_overrides[get_drive_downloader] = lambda: raise_not_found
        response = client.post(
            "/detect",
            json=_detect_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 404
        detail = response.json()["detail"]
        assert "共有" in detail  # サービスアカウント共有のヒントを含む


class TestInlineImages:
    """include_images 指定時はページ画像を base64 でレスポンスに同梱する。

    サービスアカウントは My Drive に保存容量を持たないため（Drive API の
    制限）、画像の Drive 保存は GAS 側がユーザー権限で行う。
    """

    def test_returns_base64_png_when_requested(self, client: TestClient) -> None:
        import base64

        import PIL.Image

        response = client.post(
            "/detect",
            json=_detect_payload(include_images=True),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        pages = response.json()["pages"]
        image_bytes = base64.b64decode(pages[0]["image_base64"])
        assert image_bytes[:3] == b"\xff\xd8\xff"
        assert PIL.Image.open(io.BytesIO(image_bytes)).width <= 1200

    def test_no_images_by_default(self, client: TestClient) -> None:
        response = client.post(
            "/detect",
            json=_detect_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert all(p["image_base64"] is None for p in response.json()["pages"])


class RecordingUploader:
    """アップロード呼び出しを記録するフェイク。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, bytes]] = []

    def __call__(self, folder_id: str, name: str, png_bytes: bytes) -> str:
        self.calls.append((folder_id, name, png_bytes))
        return f"file-id-{len(self.calls)}"


class TestDriveUpload:
    """drive_folder_id 指定時のページ画像アップロード（ビューワー用）。"""

    def test_stored_images_are_jpeg_not_png(self, client: TestClient) -> None:
        """保存用画像は JPEG にする。

        漫画のページは線画主体で PNG の圧縮が効かず、1ページ 2.3MB に
        なる。13巻で 6.35GB と Drive の無料枠15GB を圧迫するため、
        JPEG（約1/4）にする。表示用の背景画像なので画質上の問題はない。
        """
        uploader = RecordingUploader()
        app.dependency_overrides[get_drive_uploader] = lambda: uploader

        response = client.post(
            "/detect",
            json=_detect_payload(drive_folder_id="folder-123", include_images=True),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        _, name, image_bytes = uploader.calls[0]
        assert image_bytes[:3] == b"\xff\xd8\xff"  # JPEG のマジックナンバー
        assert name.endswith(".jpg")
        # 受け手が形式を判断できるよう MIME を返す
        assert response.json()["pages"][0]["image_mime"] == "image/jpeg"

    def test_uploads_each_page_and_returns_file_ids(
        self, client: TestClient
    ) -> None:
        uploader = RecordingUploader()
        app.dependency_overrides[get_drive_uploader] = lambda: uploader

        response = client.post(
            "/detect",
            json=_detect_payload(drive_folder_id="folder-123"),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        pages = response.json()["pages"]

        assert [p["image_file_id"] for p in pages] == ["file-id-1", "file-id-2"]
        assert len(uploader.calls) == 2
        folder_id, name, png_bytes = uploader.calls[0]
        assert folder_id == "folder-123"
        assert name == "page_001.jpg"
        assert png_bytes[:3] == b"\xff\xd8\xff"  # JPEG マジックナンバー

    def test_uploaded_image_is_downscaled_for_viewer(
        self, client: TestClient
    ) -> None:
        """300dpi の検出用画像をそのまま送らず、幅1200px以下に縮小して上げる。

        往復レイテンシの大きい GAS ダイアログでの表示速度対策
        （docs/spike-day1.md）。bbox は正規化座標なので縮小の影響を受けない。
        """
        import PIL.Image

        uploader = RecordingUploader()
        app.dependency_overrides[get_drive_uploader] = lambda: uploader

        client.post(
            "/detect",
            json=_detect_payload(drive_folder_id="folder-123"),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        _, _, image_bytes = uploader.calls[0]
        image = PIL.Image.open(io.BytesIO(image_bytes))
        assert image.width <= 1200

    def test_no_upload_without_folder_id(self, client: TestClient) -> None:
        uploader = RecordingUploader()
        app.dependency_overrides[get_drive_uploader] = lambda: uploader

        response = client.post(
            "/detect",
            json=_detect_payload(),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        assert response.status_code == 200
        assert uploader.calls == []
        assert all(p["image_file_id"] is None for p in response.json()["pages"])
