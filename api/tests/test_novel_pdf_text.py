"""文字の層のある PDF の取り込み（api/novel/pdf_text.py）のテスト。

PDF はテストの中で組む（pdf_text_fixtures.py）。本文は架空の短文。
"""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from api.llm_quota import DailyCallLimiter
from api.main import app, get_drive_downloader, get_llm_limiter, get_novel_transcriber
from api.novel.aozora import parse_aozora
from api.novel.ingest import document_to_dict
from api.novel.pdf_text import pdf_text_to_aozora
from api.tests.pdf_text_fixtures import horizontal_page, make_pdf, vertical_page

FULL = 30  # 満行の字数


def _full(text: str) -> str:
    assert len(text) == FULL, f"満行は {FULL} 字にする: {len(text)} 字"
    return text


PAGE_1 = horizontal_page([
    ("架空の峠", 16.0),
    _full("\u3000太郎は峠を越えようとしていた。空は高く、風は冷たく、道は細"),
    "かった。",
    "「着いたぞ。」",
    "",
    _full("\u3000花子は笑った。山の上には小さな茶屋があり、そこで二人は休ん"),
]) + [
    (114.0, 770.0 - 18.0 + 11.0, "とうげ", 5.0),  # 2行目の「峠」の上の行間に置いたルビ
    (290.0, 40.0, "1", None),  # ページ番号
]
PAGE_2 = horizontal_page(["だ。", "\u3000夕方になった。"]) + [(290.0, 40.0, "2", None)]


def _paragraphs(text: str | None) -> list[dict]:
    assert text is not None
    data = document_to_dict(parse_aozora(text))
    return [p for chapter in data["chapters"] for p in chapter["paragraphs"]]


class TestPdfTextToAozora:
    def test_行をつないで段落にする(self) -> None:
        texts = [p["text"] for p in _paragraphs(pdf_text_to_aozora(make_pdf([PAGE_1, PAGE_2]), "題"))]
        assert texts == [
            "太郎は峠を越えようとしていた。空は高く、風は冷たく、道は細かった。",
            "「着いたぞ。」",
            "花子は笑った。山の上には小さな茶屋があり、そこで二人は休んだ。",
            "夕方になった。",
        ]

    def test_空いた行は場面の区切りになる(self) -> None:
        paragraphs = _paragraphs(pdf_text_to_aozora(make_pdf([PAGE_1, PAGE_2]), "題"))
        assert [p["break_before"] for p in paragraphs] == [False, False, True, False]

    def test_大きい字の行は見出しにする(self) -> None:
        data = document_to_dict(parse_aozora(pdf_text_to_aozora(make_pdf([PAGE_1, PAGE_2]), "題") or ""))
        assert data["title"] == "題"
        assert [c["title"] for c in data["chapters"]] == ["架空の峠"]

    def test_ルビの小さい字とページ番号は本文に入れない(self) -> None:
        text = pdf_text_to_aozora(make_pdf([PAGE_1, PAGE_2]), "題") or ""
        assert "とうげ" not in text
        assert not any(line.strip() in ("1", "2") for line in text.split("\n"))

    def test_本文の山括弧はルビと読まれない形にする(self) -> None:
        page = horizontal_page([_full("\u3000彼は《笑った》と言った。" + "あ" * 17), "おわり。"])
        text = pdf_text_to_aozora(make_pdf([page]), "題") or ""
        assert "彼は≪笑った≫と言った。" in text


    def test_字の間の1字分の空きは全角空白にする(self) -> None:
        # Chrome で印刷した PDF では、文中の全角空白が字として入らない。「！」の後を1字分空ける
        page = horizontal_page(["", _full("\u3000" + "あ" * 28 + "。"), "おわり。"]) + [
            (72.0, 770.0, "\u3000走れ！", None),
            (72.0 + 5 * 10.5, 770.0, "メロス。", None),
        ]
        text = pdf_text_to_aozora(make_pdf([page]), "題") or ""
        assert "走れ！\u3000メロス。" in text


class TestFallback:
    """文字の層が使えないときは None を返し、文字起こしに回す。"""

    def test_縦書きは文字起こしに回す(self) -> None:
        columns = ["\u3000太郎は峠を越えようとしていた。空は高", "く、風は冷たかった。"] * 4
        assert pdf_text_to_aozora(make_pdf([vertical_page(columns)]), "題") is None

    def test_文字の無い_PDF_は文字起こしに回す(self) -> None:
        assert pdf_text_to_aozora(make_pdf([[], []]), "題") is None

    def test_文字がわずかなら文字起こしに回す(self) -> None:
        # 画像の PDF に、題名だけが文字で入っているもの
        assert pdf_text_to_aozora(make_pdf([horizontal_page(["架空の峠"]), []]), "題") is None


class NoTranscriber:
    def transcribe_page(self, image: object) -> object:
        raise AssertionError("文字の層のある PDF では、文字起こしを呼ばない")


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("API_KEY", "k")
    files = {"text-pdf": make_pdf([PAGE_1, PAGE_2])}
    app.dependency_overrides[get_drive_downloader] = lambda: files.__getitem__
    app.dependency_overrides[get_novel_transcriber] = lambda: NoTranscriber()
    app.dependency_overrides[get_llm_limiter] = lambda: DailyCallLimiter(0)
    yield TestClient(app)
    app.dependency_overrides.clear()


class TestIngestEndpoint:
    def test_文字の層があれば_AI_を呼ばず_上限にも数えない(self, client: TestClient) -> None:
        response = client.post(
            "/novel/ingest",
            json={"drive_file_id": "text-pdf", "filename": "架空の峠.pdf", "page_range": [1, 8]},
            headers={"X-Api-Key": "k"},
        )

        assert response.status_code == 200
        body = response.json()
        assert body["method"] == "text_layer"
        assert body["paragraph_count"] == 4
        # 1回で全ページを返す。GAS は残りの範囲を足さない
        assert body["source_pages"] is None
