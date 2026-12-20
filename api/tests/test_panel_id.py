"""panel_id 発行ユーティリティのテスト。

panel_id はコマの不変キーであり、形式は ``p{page:03d}-{rand4}``。
GAS 側（gas/PanelId.gs）と同一形式であることが契約。
"""

import re

import pytest

from api.panel_id import PANEL_ID_PATTERN, is_valid_panel_id, new_panel_id


class TestNewPanelId:
    """new_panel_id() の仕様テスト。"""

    def test_format_matches_contract(self) -> None:
        """`p{page:03d}-{rand4}` 形式（rand4 は英小文字+数字4桁）に一致する。"""
        panel_id = new_panel_id(1)
        assert re.fullmatch(r"p\d{3,}-[0-9a-z]{4}", panel_id)

    def test_page_is_zero_padded_to_three_digits(self) -> None:
        """ページ番号は3桁ゼロ埋めされる。"""
        assert new_panel_id(5).startswith("p005-")
        assert new_panel_id(42).startswith("p042-")
        assert new_panel_id(123).startswith("p123-")

    def test_page_over_999_is_not_truncated(self) -> None:
        """1000ページ以上でも切り詰めずそのまま使う。"""
        assert new_panel_id(1234).startswith("p1234-")

    def test_suffix_is_random(self) -> None:
        """乱数サフィックスにより ID が実用上衝突しない。"""
        ids = {new_panel_id(1) for _ in range(200)}
        # 36^4 = 1,679,616 通りに対して200個なので、重複はほぼ起こらない
        assert len(ids) >= 199

    @pytest.mark.parametrize("invalid_page", [0, -1])
    def test_rejects_non_positive_page(self, invalid_page: int) -> None:
        """ページ番号は1始まり。0以下は ValueError。"""
        with pytest.raises(ValueError):
            new_panel_id(invalid_page)


class TestIsValidPanelId:
    """is_valid_panel_id() の仕様テスト。"""

    @pytest.mark.parametrize(
        "valid_id",
        ["p001-a3f9", "p042-0000", "p999-zzzz", "p1234-ab12"],
    )
    def test_accepts_valid_ids(self, valid_id: str) -> None:
        assert is_valid_panel_id(valid_id)

    @pytest.mark.parametrize(
        "invalid_id",
        [
            "",
            "p01-abcd",  # ページ2桁
            "001-abcd",  # プレフィックス欠落
            "p001-ABCD",  # 大文字は不可
            "p001-abc",  # サフィックス3桁
            "p001-abcde",  # サフィックス5桁
            "p001_abcd",  # 区切りがアンダースコア
            "p001-ab!d",  # 記号は不可
        ],
    )
    def test_rejects_invalid_ids(self, invalid_id: str) -> None:
        assert not is_valid_panel_id(invalid_id)


class TestPattern:
    """PANEL_ID_PATTERN が公開されており、単体でも使えること。"""

    def test_pattern_is_compiled_regex(self) -> None:
        assert PANEL_ID_PATTERN.fullmatch("p001-a3f9")
