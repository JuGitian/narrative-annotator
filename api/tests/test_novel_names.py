"""文字起こしで取り違えた似た字を寄せる（api/novel/names.py）のテスト。

本文は架空の短文。
"""

import pytest

from api.novel.names import apply_fixes, name_fixes, similar_counts


def _text(right: str, wrong: str, rights: int, wrongs: int) -> str:
    return "。".join([f"{right}は歩いた"] * rights + [f"{wrong}は止まった"] * wrongs)


class TestRoster:
    """名簿の名前に、似た字が1字だけ違う表記を寄せる。"""

    def test_名簿の名前の似た字の違いを寄せる(self) -> None:
        text = "巳之助は町へ出た。己之助は笑った。"
        assert name_fixes(text, ["巳之助"]) == {"己之助": "巳之助"}

    def test_名簿の側が少なくても寄せる(self) -> None:
        text = _text("巳之助", "己之助", 1, 9)
        assert name_fixes(text, ["巳之助"]) == {"己之助": "巳之助"}

    def test_似た字の組でない違いは寄せない(self) -> None:
        assert name_fixes("巳之助は来た。巳之介は来た。", ["巳之助"]) == {}

    def test_変種も名簿にあれば寄せない(self) -> None:
        text = "巳之助は来た。己之助も来た。"
        assert name_fixes(text, ["巳之助", "己之助"]) == {}

    def test_一字の名前は扱わない(self) -> None:
        assert name_fixes("己は来た。巳は来た。", ["巳"]) == {}

    def test_カタカナの名前の長音と漢数字(self) -> None:
        text = "メーテルが来た。メ一テルが笑った。"
        assert name_fixes(text, ["メーテル"]) == {"メ一テル": "メーテル"}


class TestMajority:
    """名簿が無くても、本文で何度も出る表記に、まれな表記を寄せる。"""

    def test_多い表記にまれな表記を寄せる(self) -> None:
        text = _text("巳之助", "己之助", 30, 3)
        assert name_fixes(text, []) == {"己之助": "巳之助"}

    def test_四倍あれば寄せる(self) -> None:
        # PDF は 8 ページずつ起こす。ランプの 9〜16 ページは 33 対 7 だった
        text = _text("巳之助", "己之助", 32, 8)
        assert name_fixes(text, []) == {"己之助": "巳之助"}

    def test_差が小さければ寄せない(self) -> None:
        text = _text("巳之助", "己之助", 10, 4)
        assert name_fixes(text, []) == {}

    def test_多い側が少なすぎれば寄せない(self) -> None:
        text = _text("巳之助", "己之助", 4, 0) + "。己之助"
        assert name_fixes(text, []) == {}

    def test_句読点や括弧をまたいでは比べない(self) -> None:
        # 「巳」の前後は句読点と括弧だけなので、3字の並びが作れない
        text = "".join(["「巳」。"] * 20 + ["「己」。"])
        assert name_fixes(text, []) == {}

    def test_ルビの記号をまたいでは比べない(self) -> None:
        text = "。".join(["｜巳之助《みのすけ》"] * 20 + ["｜己之助《みのすけ》"] * 2)
        fixes = name_fixes(text, [])
        assert all("｜" not in key and "《" not in key for key in fixes)
        assert apply_fixes(text, fixes).count("巳之助") == 22


class TestApplyFixes:
    def test_置き換える(self) -> None:
        assert apply_fixes("己之助は来た", {"己之助": "巳之助"}) == "巳之助は来た"

    def test_空なら変えない(self) -> None:
        assert apply_fixes("己之助は来た", {}) == "己之助は来た"

    @pytest.mark.parametrize("text", ["自己紹介", "己の道"])
    def test_名前でない語は変えない(self, text: str) -> None:
        assert apply_fixes(text, {"己之助": "巳之助"}) == text


class TestSimilarCounts:
    """分けて呼んだ結果を通して、本文の多数を数えるための並び。"""

    def test_似た字を含む漢字とカタカナの並びを数える(self) -> None:
        text = "巳之助は来た。メーテルは巳之助を見た。"
        assert similar_counts(text) == {"巳之助": 2, "メーテ": 1, "ーテル": 1}

    def test_ひらがなの入る並びと_似た字の無い並びは数えない(self) -> None:
        assert similar_counts("その日の朝。山田太郎。") == {}
