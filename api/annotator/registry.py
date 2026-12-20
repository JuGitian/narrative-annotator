"""アノテーター実装のレジストリ。

設定文字列（環境変数 `ANNOTATOR` または `_meta` シート）から実装を
解決する。コードを変えずに差し替えられることが目的
（docs/PHASE2_DESIGN.md §7.2）。

    ANNOTATOR=llm:gemini-3.5-flash-lite   … 現在
    ANNOTATOR=hybrid:gemini+lab-clf-v3    … 分類だけ自前に
    ANNOTATOR=lab:narrative-vlm-v1        … 全部自前に
"""

from collections.abc import Callable
from dataclasses import dataclass

from api.annotator.base import SceneAnnotator


class UnknownAnnotatorError(ValueError):
    """設定された名前に対応する実装が無い。"""


@dataclass(frozen=True)
class AnnotatorSpec:
    """設定文字列を解析した結果。

    Attributes:
        name: 実装名（"llm" / "hybrid" / "lab" など）。
        model: 実装に渡すモデル指定。省略時は None。
    """

    name: str
    model: str | None


# 実装名 → ファクトリ
_FACTORIES: dict[str, Callable[[AnnotatorSpec], SceneAnnotator]] = {}


def register_annotator(
    name: str, factory: Callable[[AnnotatorSpec], SceneAnnotator]
) -> None:
    """実装を登録する。

    Args:
        name: 実装名。設定文字列のコロンより前と一致させる。
        factory: 仕様を受け取って実装を作る関数。
    """
    _FACTORIES[name] = factory


def available_annotators() -> list[str]:
    """登録済みの実装名を返す（設定ミス時の案内に使う）。"""
    return sorted(_FACTORIES)


def parse_annotator_spec(setting: str) -> AnnotatorSpec:
    """設定文字列を実装名とモデル指定に分ける。

    Args:
        setting: "llm" や "llm:gemini-3.5-flash-lite" の形式。

    Returns:
        解析結果。

    Raises:
        UnknownAnnotatorError: 空文字の場合。
    """
    value = (setting or "").strip()
    if not value:
        raise UnknownAnnotatorError(
            "アノテーターが指定されていません。利用可能: "
            + ", ".join(available_annotators())
        )
    name, _, model = value.partition(":")
    return AnnotatorSpec(name=name.strip(), model=model.strip() or None)


def resolve_annotator(setting: str) -> SceneAnnotator:
    """設定文字列から実装を作る。

    Args:
        setting: "実装名" または "実装名:モデル名"。

    Returns:
        契約を満たすアノテーター。

    Raises:
        UnknownAnnotatorError: 未登録の実装名が指定された場合。
    """
    spec = parse_annotator_spec(setting)
    factory = _FACTORIES.get(spec.name)
    if factory is None:
        raise UnknownAnnotatorError(
            f"未登録のアノテーターです: {spec.name!r}。利用可能: "
            + ", ".join(available_annotators())
        )
    return factory(spec)
