"""読むだけの見本（本文とシーンの分類を並べた HTML）を作る道具のテスト。

分類の名前は架空の語を使う（研究室の定義の語をリポジトリに入れない）。
"""

import pytest

from api.eval.sample_doc import SampleMismatchError, build_sample_html
from api.novel.aozora import parse_aozora

TEXT = """テスト作品
テスト作者

-------------------------------------------------------
【テキスト中に現れる記号について】

《》：ルビ
-------------------------------------------------------

　太郎は山へ行った。
「行くぞ<b>。」
　次郎は川へ行った。

底本：「テスト全集」テスト書房
入力：入力者甲
校正：校正者乙
"""


def _doc():
    return parse_aozora(TEXT)


def _rows(doc, scenes=(1, 1, 2)):
    paras = [p for c in doc.chapters for p in c.paragraphs]
    rows = []
    for p, scene in zip(paras, scenes):
        rows.append({
            "paragraph_id": p.paragraph_id, "scene": scene,
            "mid_category": f"架空の中{scene}", "sub_category": f"架空の小{scene}",
            "subject": "太郎", "object": "", "summary": f"あらすじ{scene}<script>",
            "reason": "理由", "confidence": 0.9, "scene_characters": "太郎",
            "scene_emotions": "太郎:喜び", "speaker": "太郎" if "「" in p.text else "",
        })
    return rows


class TestBuildSampleHtml:
    def test_シーンごとに見出しと分類と本文を並べる(self) -> None:
        doc = _doc()
        html = build_sample_html(doc, {"rows": _rows(doc), "characters": ["太郎", "次郎"]}, model="m-1", analyzed_on="12/25")
        assert html.startswith("<!DOCTYPE html>")
        assert html.index("シーン 1") < html.index("シーン 2")
        assert "架空の中1 / 架空の小1" in html and "架空の中2 / 架空の小2" in html
        assert html.index("太郎は山へ行った") < html.index("シーン 2") < html.index("次郎は川へ行った")
        assert "［話者: 太郎］" in html
        assert "m-1" in html and "12/25" in html

    def test_本文とAIの値をエスケープする(self) -> None:
        doc = _doc()
        html = build_sample_html(doc, {"rows": _rows(doc), "characters": []}, model="m", analyzed_on="d")
        assert "<script>" not in html and "&lt;script&gt;" in html
        assert "行くぞ&lt;b&gt;" in html

    def test_表の見出しに太字を使わない(self) -> None:
        """Google ドキュメントに変換すると、表の中の太字が ** の記号で残るため。"""
        doc = _doc()
        html = build_sample_html(doc, {"rows": _rows(doc), "characters": []}, model="m", analyzed_on="d")
        assert "<td><b>" not in html

    def test_青空文庫の末尾の情報をそのまま載せ_加工したことを書く(self) -> None:
        doc = _doc()
        html = build_sample_html(doc, {"rows": _rows(doc), "characters": []}, model="m", analyzed_on="d")
        assert "底本：「テスト全集」テスト書房" in html
        assert "入力：入力者甲" in html and "校正：校正者乙" in html
        assert "青空文庫のファイルそのものではありません" in html

    def test_外へ共有しない注意を冒頭に書く(self) -> None:
        doc = _doc()
        html = build_sample_html(doc, {"rows": _rows(doc), "characters": []}, model="m", analyzed_on="d")
        assert html.index("外へ共有しないでください") < html.index("シーン 1")

    def test_結果に無い段落があれば作らずに止める(self) -> None:
        doc = _doc()
        rows = _rows(doc)[:-1]
        with pytest.raises(SampleMismatchError, match="1 / 3"):
            build_sample_html(doc, {"rows": rows, "characters": []}, model="m", analyzed_on="d")

    def test_本文に無い段落の結果があれば止める(self) -> None:
        doc = _doc()
        rows = _rows(doc) + [dict(_rows(doc)[0], paragraph_id="p-9999")]
        with pytest.raises(SampleMismatchError):
            build_sample_html(doc, {"rows": rows, "characters": []}, model="m", analyzed_on="d")
