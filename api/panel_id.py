"""panel_id 発行ユーティリティ。

panel_id はコマを一意に識別する不変キー。形式は ``p{page:03d}-{rand4}``
（例: ``p001-a3f9``）。行番号や配列インデックスではなく、常にこのキーで
コマを識別する。GAS 側の実装（gas/PanelId.gs）と同一形式を保つこと。
"""

import re
import secrets

# サフィックスに使う文字集合。GAS 側と一致させる
_SUFFIX_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
_SUFFIX_LENGTH = 4

# panel_id の正規表現。ページは3桁ゼロ埋め（1000ページ以上はそのまま）
PANEL_ID_PATTERN: re.Pattern[str] = re.compile(r"p\d{3,}-[0-9a-z]{4}")


def new_panel_id(page: int) -> str:
    """新しい panel_id を発行する。

    Args:
        page: ページ番号（1始まり）。

    Returns:
        ``p{page:03d}-{rand4}`` 形式の panel_id。

    Raises:
        ValueError: page が1未満の場合。
    """
    if page < 1:
        raise ValueError(f"page must be >= 1, got {page}")
    suffix = "".join(secrets.choice(_SUFFIX_ALPHABET) for _ in range(_SUFFIX_LENGTH))
    return f"p{page:03d}-{suffix}"


def is_valid_panel_id(panel_id: str) -> bool:
    """文字列が panel_id 形式に一致するか判定する。

    Args:
        panel_id: 判定対象の文字列。

    Returns:
        形式に完全一致すれば True。
    """
    return PANEL_ID_PATTERN.fullmatch(panel_id) is not None
