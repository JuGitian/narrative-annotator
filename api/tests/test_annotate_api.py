"""POST /annotate のテスト。

シートが持つコマ（panel_id とコマ番号）を受け取り、シーン単位の
アノテーションをコマ単位に展開して返す。1コマ = 1行でシートに書き戻せる
形にすることが契約（docs/PHASE2_DESIGN.md §2）。

VLM 呼び出しは依存性注入でフェイクに差し替える。
"""

import io
from collections.abc import Iterator

import pypdfium2 as pdfium
import pytest
from fastapi.testclient import TestClient

from api.main import app, get_annotator, get_drive_downloader

TEST_API_KEY = "test-api-key"


def _make_pdf(page_count: int) -> bytes:
    pdf = pdfium.PdfDocument.new()
    for _ in range(page_count):
        pdf.new_page(595, 842)
    buffer = io.BytesIO()
    pdf.save(buffer)
    return buffer.getvalue()


class FakeAnnotator:
    """コマ番号1〜2を第1シーン、3を第2シーンに割り当てるフェイク。渡されたモデル名を覚える。"""

    model_id = "fake/v1"

    def __init__(self) -> None:
        self.models: list[str | None] = []

    def annotate_pages(
        self, pages, taxonomy, characters, context, start_scene, emotions=None, model=None
    ):
        self.models.append(model)
        return [
            {
                "scene": start_scene,
                "panel_numbers": [1, 2],
                "summary": "斉藤が登場する",
                "subject": "斉藤",
                "mid_category": "到来",
                "sub_category": "初出",
                "object": "",
                "reason": "初登場のため",
                "confidence": 0.9,
            },
            {
                "scene": start_scene + 1,
                "panel_numbers": [3],
                "summary": "斉藤が去る",
                "subject": "斉藤",
                "mid_category": "離脱",
                "sub_category": "分離",
                "object": "",
                "reason": "別れの場面",
                "confidence": 0.8,
            },
        ]


TAXONOMY = {
    "version": "test-v1",
    "categories": [
        {"domain": "領域甲", "mid": "到来", "subs": ["初出", "再来"]},
        {"domain": "領域乙", "mid": "離脱", "subs": ["消失", "分離"]},
    ],
}


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    fake = FakeAnnotator()
    app.dependency_overrides[get_annotator] = lambda: fake
    app.dependency_overrides[get_drive_downloader] = lambda: (
        lambda file_id: _make_pdf(3)
    )
    with TestClient(app) as test_client:
        test_client.fake = fake  # type: ignore[attr-defined]
        yield test_client
    app.dependency_overrides.clear()


def _payload(**overrides) -> dict:
    payload = {
        "drive_file_id": "1AbC_dummy",
        "volume": "1巻",
        "title": "第1話 研修医の夜",
        "start_scene": 1,
        "taxonomy": TAXONOMY,
        "characters": ["斉藤"],
        "pages": [
            {
                "page": 1,
                "panels": [
                    {"panel_id": "p001-aaaa", "koma": 1,
                     "bbox": [0.5, 0.0, 0.5, 0.5]},
                    {"panel_id": "p001-bbbb", "koma": 2,
                     "bbox": [0.0, 0.0, 0.5, 0.5]},
                ],
            },
            {
                "page": 2,
                "panels": [
                    {"panel_id": "p002-cccc", "koma": 3,
                     "bbox": [0.0, 0.0, 1.0, 1.0]},
                ],
            },
        ],
    }
    payload.update(overrides)
    return payload


class TestAnnotateAuth:
    def test_missing_api_key_is_401(self, client: TestClient) -> None:
        assert client.post("/annotate", json=_payload()).status_code == 401


class TestAnnotate:
    def test_returns_one_entry_per_panel(self, client: TestClient) -> None:
        """1コマ = 1行で書き戻せるよう、コマ単位に展開して返す。"""
        response = client.post(
            "/annotate", json=_payload(), headers={"X-Api-Key": TEST_API_KEY}
        )
        assert response.status_code == 200
        panels = response.json()["panels"]
        assert [p["panel_id"] for p in panels] == [
            "p001-aaaa", "p001-bbbb", "p002-cccc"
        ]

    def test_scene_values_are_copied_to_every_panel_of_the_scene(
        self, client: TestClient
    ) -> None:
        """シーン単位の項目は同一シーンの全コマに複製する。"""
        response = client.post(
            "/annotate", json=_payload(), headers={"X-Api-Key": TEST_API_KEY}
        )
        panels = {p["panel_id"]: p for p in response.json()["panels"]}
        assert panels["p001-aaaa"]["scene"] == 1
        assert panels["p001-bbbb"]["scene"] == 1
        assert panels["p001-aaaa"]["subject"] == panels["p001-bbbb"]["subject"]
        assert panels["p002-cccc"]["scene"] == 2

    def test_scene_numbers_start_from_the_requested_value(
        self, client: TestClient
    ) -> None:
        """話ごとに1から振り直せるよう、開始番号を呼び出し側が決める。"""
        response = client.post(
            "/annotate",
            json=_payload(start_scene=10),
            headers={"X-Api-Key": TEST_API_KEY},
        )
        scenes = {p["scene"] for p in response.json()["panels"]}
        assert scenes == {10, 11}

    def test_invalid_category_is_flagged(self, client: TestClient) -> None:
        """体系に無い小カテゴリは検証結果に表れる。"""
        class BadAnnotator(FakeAnnotator):
            def annotate_pages(
                self, pages, taxonomy, characters, context, start,
                emotions=None, model=None
            ):
                return [{
                    "scene": start, "panel_numbers": [1],
                    "summary": "x", "subject": "斉藤",
                    "mid_category": "到来", "sub_category": "存在しない",
                    "object": "", "reason": "", "confidence": 0.9,
                }]

        app.dependency_overrides[get_annotator] = lambda: BadAnnotator()
        response = client.post(
            "/annotate", json=_payload(), headers={"X-Api-Key": TEST_API_KEY}
        )
        panel = response.json()["panels"][0]
        assert panel["category_status"] == "要確認"
        assert panel["confidence"] <= 0.3

    def test_panels_not_assigned_to_any_scene_are_returned_empty(
        self, client: TestClient
    ) -> None:
        """割り当て漏れのコマも行として返す（シートの行と1対1にするため）。"""
        class PartialAnnotator(FakeAnnotator):
            def annotate_pages(
                self, pages, taxonomy, characters, context, start,
                emotions=None, model=None
            ):
                return [{
                    "scene": start, "panel_numbers": [1],
                    "summary": "x", "subject": "斉藤",
                    "mid_category": "到来", "sub_category": "初出",
                    "object": "", "reason": "", "confidence": 0.9,
                }]

        app.dependency_overrides[get_annotator] = lambda: PartialAnnotator()
        response = client.post(
            "/annotate", json=_payload(), headers={"X-Api-Key": TEST_API_KEY}
        )
        panels = {p["panel_id"]: p for p in response.json()["panels"]}
        assert panels["p002-cccc"]["scene"] is None
        assert panels["p002-cccc"]["subject"] == ""

    def test_reports_the_model_used(self, client: TestClient) -> None:
        """どのモデルが付けた注釈かを必ず返す（再現性のため）。"""
        response = client.post(
            "/annotate", json=_payload(), headers={"X-Api-Key": TEST_API_KEY}
        )
        assert response.json()["model"] == "fake/v1"


def test_returns_characters_found_in_the_work(client: TestClient) -> None:
    """名簿を渡さなくても、読み取れた人物名を返す。

    _characters シートを人手で埋めなくても分析できるようにするため。
    呼び出し側はこれを名簿へ追記し、次のチャンクへ渡して表記を揃える。
    """
    response = client.post(
        "/annotate",
        headers={"X-Api-Key": TEST_API_KEY},
        json={
            "drive_file_id": "dummy",
            "taxonomy": TAXONOMY,
            "characters": [],
            "pages": [
                {
                    "page": 1,
                    "panels": [
                        {"panel_id": "p001-aaaa", "koma": 1,
                         "bbox": [0, 0, 0.5, 0.5]},
                        {"panel_id": "p001-bbbb", "koma": 2,
                         "bbox": [0.5, 0, 0.5, 0.5]},
                    ],
                }
            ],
        },
    )
    assert response.status_code == 200
    assert response.json()["characters"] == ["斉藤"]


def test_does_not_return_characters_already_known(client: TestClient) -> None:
    """既に名簿にある人物は追記不要なので返さない。"""
    response = client.post(
        "/annotate",
        headers={"X-Api-Key": TEST_API_KEY},
        json={
            "drive_file_id": "dummy",
            "taxonomy": TAXONOMY,
            "characters": ["斉藤"],
            "pages": [
                {
                    "page": 1,
                    "panels": [
                        {"panel_id": "p001-aaaa", "koma": 1,
                         "bbox": [0, 0, 0.5, 0.5]},
                    ],
                }
            ],
        },
    )
    assert response.status_code == 200
    assert response.json()["characters"] == []


class TestModelPerWork:
    """作品ごとのモデル（works の「モデル」列）を、漫画の分析にも効かせる（docs/NOVEL_DESIGN.md §4）。"""

    def _post(self, client: TestClient, **overrides):
        return client.post("/annotate", json=_payload(**overrides), headers={"X-Api-Key": TEST_API_KEY})

    def test_model_override_is_passed_and_reported(self, client: TestClient) -> None:
        body = self._post(client, model="gemini-3.8-flash").json()

        assert client.fake.models == ["gemini-3.8-flash"]  # type: ignore[attr-defined]
        assert body["model"] == "gemini-3.8-flash"

    def test_without_override_uses_the_default(self, client: TestClient) -> None:
        body = self._post(client).json()

        assert client.fake.models == [None]  # type: ignore[attr-defined]
        assert body["model"] == "fake/v1"

    def test_unknown_model_override_is_400(self, client: TestClient) -> None:
        response = self._post(client, model="some-unknown-model")

        assert response.status_code == 400
        assert client.fake.models == []  # type: ignore[attr-defined]


class TestBrokenTaxonomyOnAnnotate:
    """漫画の分析でも、壊れた体系は AI と PDF の取得の前に原因つきの 400 にする。"""

    def test_empty_categories_is_400_before_download(self, client: TestClient) -> None:
        response = client.post("/annotate", json=_payload(taxonomy={"version": "x", "categories": []}),
                               headers={"X-Api-Key": TEST_API_KEY})

        assert response.status_code == 400
        assert "_categories" in response.json()["detail"]
        assert client.fake.models == []  # type: ignore[attr-defined]
