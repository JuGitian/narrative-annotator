"""EPUB の取り込み（api/novel/epub.py）のテスト。

EPUB はテストの中で zipfile で作る。本文は架空の短文。
"""

import io
import zipfile

import pytest

from api.novel.epub import MAX_UNPACKED_BYTES, EpubError, epub_to_aozora
from api.novel.ingest import UnsupportedNovelFormat, document_to_dict, ingest_bytes

CONTAINER = """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>"""


def _opf(spine: str, manifest: str = "") -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>架空の峠</dc:title><dc:creator>山田 太郎</dc:creator>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="c1" href="text/one.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/two.xhtml" media-type="application/xhtml+xml"/>
    <item id="note" href="text/note.xhtml" media-type="application/xhtml+xml"/>
    {manifest}
  </manifest>
  <spine>{spine}</spine>
</package>"""


def _xhtml(body: str) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>頭の題</title>
<style>p {{ margin: 0 }}</style></head><body>{body}</body></html>"""


ONE = _xhtml(
    "<h2>一</h2>"
    "<p>\u3000太郎は<ruby>峠<rp>（</rp><rt>とうげ</rt><rp>）</rp></ruby>を"
    "<br/>越えた。</p>"
    "<p>「着いた&#x3002;」</p>"
)
TWO = _xhtml(
    "<h2>二</h2>"
    "<p>朝が来た。</p><p><br/></p><p>夜が来た。</p>"
    "<p><ruby><rb>花</rb><rt>はな</rt><rb>子</rb><rt>こ</rt></ruby>は《笑った》。</p>"
)
NAV = _xhtml("<nav><ol><li>一</li><li>二</li></ol></nav>")
NOTE = _xhtml("<p>目次から外した注。</p>")


def _epub(files: dict[str, str | bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("mimetype", "application/epub+zip")
        for name, content in files.items():
            archive.writestr(name, content)
    return buffer.getvalue()


def _book(spine: str = '<itemref idref="nav"/><itemref idref="c2"/><itemref idref="c1"/>'
          '<itemref idref="note" linear="no"/>') -> bytes:
    return _epub({
        "META-INF/container.xml": CONTAINER,
        "OEBPS/content.opf": _opf(spine),
        "OEBPS/nav.xhtml": NAV,
        "OEBPS/text/one.xhtml": ONE,
        "OEBPS/text/two.xhtml": TWO,
        "OEBPS/text/note.xhtml": NOTE,
    })


class TestEpubToAozora:
    def test_題名と著者を1行目と2行目に置く(self) -> None:
        lines = epub_to_aozora(_book()).split("\n")
        assert lines[:3] == ["架空の峠", "山田 太郎", ""]

    def test_spine_の順に読み_目次と_linear_no_は除く(self) -> None:
        text = epub_to_aozora(_book())
        assert text.index("［＃大見出し］二") < text.index("［＃大見出し］一")
        assert "目次から外した注" not in text
        assert "頭の題" not in text and "margin" not in text

    def test_ルビを青空文庫の形にし_rp_は捨てる(self) -> None:
        text = epub_to_aozora(_book())
        assert "太郎は｜峠《とうげ》を越えた。" in text
        assert "｜花《はな》｜子《こ》" in text

    def test_本文の山括弧はルビと読まれない形にする(self) -> None:
        assert "は≪笑った≫。" in epub_to_aozora(_book())


class TestIngestEpub:
    def test_章の順と段落とルビ(self) -> None:
        data = document_to_dict(ingest_bytes(_book(), "a.epub"))

        assert data["title"] == "架空の峠"
        assert data["author"] == "山田 太郎"
        assert [c["title"] for c in data["chapters"]] == ["二", "一"]
        two, one = data["chapters"]
        assert [p["text"] for p in one["paragraphs"]] == ["太郎は峠を越えた。", "「着いた。」"]
        assert one["paragraphs"][0]["rubies"] == [{"base": "峠", "reading": "とうげ", "start": 3}]
        assert one["paragraphs"][1]["kind"] == "会話"

    def test_空の段落は区切りになる(self) -> None:
        two = document_to_dict(ingest_bytes(_book(), "a.epub"))["chapters"][0]
        assert [p["break_before"] for p in two["paragraphs"]] == [False, True, False]

    def test_ルビが2つ続いても読みに分ける(self) -> None:
        two = document_to_dict(ingest_bytes(_book(), "a.epub"))["chapters"][0]
        assert two["paragraphs"][2]["text"] == "花子は≪笑った≫。"
        assert [r["reading"] for r in two["paragraphs"][2]["rubies"]] == ["はな", "こ"]


class TestEpubFromCommonTools:
    """よく使われる作り方の EPUB（縦書き・見出しの class・挿絵・縦中横・傍点）。"""

    def _one(self, body: str) -> dict:
        css = "html { writing-mode: vertical-rl; -epub-writing-mode: vertical-rl; }"
        opf = _opf('<itemref idref="c1"/>', '<item id="css" href="style/v.css" media-type="text/css"/>'
                   '<item id="i1" href="images/i1.png" media-type="image/png"/>')
        data = _epub({
            "META-INF/container.xml": CONTAINER,
            "OEBPS/content.opf": opf,
            "OEBPS/style/v.css": css,
            "OEBPS/images/i1.png": b"\x89PNG\r\n",
            "OEBPS/text/one.xhtml": _xhtml(body),
        })
        return document_to_dict(ingest_bytes(data, "a.epub"))

    def test_class_に_midashi_の付いた段落を章の見出しにする(self) -> None:
        data = self._one('<p class="o-midashi">一</p><p>\u3000朝が来た。</p>'
                         '<div class="naka-midashi"><a id="m2">二</a></div><p>\u3000夜が来た。</p>')

        assert [c["title"] for c in data["chapters"]] == ["一", "二"]
        assert [p["text"] for c in data["chapters"] for p in c["paragraphs"]] == ["朝が来た。", "夜が来た。"]

    def test_挿絵と縦中横と傍点で本文が崩れない(self) -> None:
        data = self._one('<h3>一</h3><p>\u3000太郎は<span class="tcy">12</span>歳で'
                         '<em class="sesame_dot">峠</em>を越えた。</p>'
                         '<div class="illust"><img src="../images/i1.png" alt="挿絵"/></div>'
                         '<p>「着いた。」</p>')

        paragraphs = data["chapters"][0]["paragraphs"]
        assert [p["text"] for p in paragraphs] == ["太郎は12歳で峠を越えた。", "「着いた。」"]
        assert paragraphs[1]["break_before"] is False

    def test_ルビが続いても読みを前の字に広げない(self) -> None:
        data = self._one('<h3>一</h3><p>\u3000<ruby>眼鏡<rt>めがね</rt></ruby>'
                         '<ruby>越<rt>ご</rt></ruby>しに見た。</p>')

        assert data["chapters"][0]["paragraphs"][0]["rubies"] == [
            {"base": "眼鏡", "reading": "めがね", "start": 0}, {"base": "越", "reading": "ご", "start": 2}]


class TestBrokenEpub:
    def test_zip_でなければ断る(self) -> None:
        with pytest.raises(UnsupportedNovelFormat, match="EPUB"):
            ingest_bytes(b"not a zip", "a.epub")

    def test_container_が無ければ断る(self) -> None:
        with pytest.raises(EpubError):
            epub_to_aozora(_epub({"OEBPS/content.opf": _opf("")}))

    def test_本文が無ければ断る(self) -> None:
        with pytest.raises(EpubError, match="本文"):
            epub_to_aozora(_book('<itemref idref="nav"/>'))

    def test_展開すると大きすぎるものは断る(self) -> None:
        big = _epub({
            "META-INF/container.xml": CONTAINER,
            "OEBPS/content.opf": _opf('<itemref idref="c1"/>'),
            "OEBPS/text/one.xhtml": "あ" * (MAX_UNPACKED_BYTES // 3 + 10),
        })
        with pytest.raises(EpubError, match="大きすぎ"):
            epub_to_aozora(big)

    def test_zip_の外を指す_href_は読まない(self) -> None:
        book = _epub({
            "META-INF/container.xml": CONTAINER,
            "OEBPS/content.opf": _opf('<itemref idref="evil"/><itemref idref="c1"/>',
                                      '<item id="evil" href="../../etc/passwd" media-type="application/xhtml+xml"/>'),
            "OEBPS/text/one.xhtml": ONE,
        })
        assert "太郎は" in epub_to_aozora(book)


def _encryption(algorithm: str, uri: str) -> str:
    return (
        '<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" '
        'xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData>'
        f'<enc:EncryptionMethod Algorithm="{algorithm}"/>'
        f'<enc:CipherData><enc:CipherReference URI="{uri}"/></enc:CipherData>'
        '</enc:EncryptedData></encryption>'
    )


def _book_with(extra: dict[str, str]) -> bytes:
    files = {
        "META-INF/container.xml": CONTAINER,
        "OEBPS/content.opf": _opf('<itemref idref="c1"/>'),
        "OEBPS/text/one.xhtml": ONE,
        "OEBPS/text/two.xhtml": TWO,
    }
    files.update(extra)
    return _epub(files)


class TestDrmEpub:
    """DRM（コピー防止）のある EPUB は読めない。理由の分かる案内で断る（外し方は案内しない）。"""

    def test_本文が暗号化されていれば_DRM_と分かるように断る(self) -> None:
        data = _book_with({"META-INF/encryption.xml": _encryption(
            "http://www.w3.org/2001/04/xmlenc#aes128-cbc", "OEBPS/text/one.xhtml")})
        with pytest.raises(EpubError, match="DRM"):
            epub_to_aozora(data)

    def test_権利の情報があれば_DRM_と分かるように断る(self) -> None:
        data = _book_with({"META-INF/rights.xml": "<rights/>"})
        with pytest.raises(EpubError, match="DRM"):
            epub_to_aozora(data)

    def test_フォントの難読化だけなら_DRM_ではないので読む(self) -> None:
        data = _book_with({"META-INF/encryption.xml": _encryption(
            "http://www.idpf.org/2008/embedding", "OEBPS/fonts/a.otf")})
        assert epub_to_aozora(data).strip()

    def test_取り込みの画面にも_DRM_の理由が出る(self) -> None:
        data = _book_with({"META-INF/rights.xml": "<rights/>"})
        with pytest.raises(UnsupportedNovelFormat, match="DRM"):
            ingest_bytes(data, "a.epub")
