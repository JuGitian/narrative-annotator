"""モデル出力のカテゴリ検証と補正。

小カテゴリは構造化出力の enum で閉じられない（Vertex AI の enum 上限は
225個に対し、研究室の体系は227個ある）。そのため体系をプロンプトに全文
載せて自由文字列で受け取り、ここで検証・補正する。

小カテゴリ名は体系全体で一意なので、小カテゴリさえ正しければ親の中
カテゴリは一意に定まる。したがって両者が食い違う場合は小カテゴリを
信頼して中カテゴリを直す。
"""

import re
import unicodedata
from enum import Enum

from api.annotator.taxonomy import Taxonomy

# 検証を通らなかった判断に与える確信度の上限。
# 高確信のままにすると人手確認から漏れてしまう
INVALID_CONFIDENCE_CAP = 0.3


class CategoryStatus(str, Enum):
    """カテゴリ検証の結果。

    Attributes:
        OK: そのまま使える。
        NORMALIZED: 表記ゆれを吸収して体系の値に合わせた。
        MID_CORRECTED: 小カテゴリから中カテゴリを直した。
        INVALID: 体系に無い値。人手確認が必要。
    """

    OK = "OK"
    NORMALIZED = "正規化"
    MID_CORRECTED = "中カテゴリ補正"
    INVALID = "要確認"


def repair_scene_categories(scene: dict, taxonomy: Taxonomy) -> dict:
    """1シーン分のカテゴリを検証・補正する。

    入力は変更せず、補正結果を含む新しい辞書を返す。

    Args:
        scene: モデルが返したシーン（mid_category / sub_category を含む）。
        taxonomy: カテゴリ体系。

    Returns:
        `category_status` を足した新しい辞書。補正した場合は
        mid_category / sub_category も書き換わる。
    """
    repaired = dict(scene)
    mid = scene.get("mid_category")
    sub = scene.get("sub_category")

    if not mid or not sub:
        repaired["category_status"] = CategoryStatus.INVALID
        return _cap_confidence(repaired)

    # 表記ゆれを吸収して体系の正式な小カテゴリ名を探す
    canonical_sub = _canonical_sub(sub, taxonomy)
    if canonical_sub is None:
        repaired["category_status"] = CategoryStatus.INVALID
        return _cap_confidence(repaired)

    true_mid = taxonomy.mid_of(canonical_sub)
    repaired["sub_category"] = canonical_sub
    repaired["mid_category"] = true_mid

    if canonical_sub != sub or _normalize(mid) != _normalize(true_mid):
        # 小カテゴリの綴りだけを直したのか、親まで変わったのかを区別する
        repaired["category_status"] = (
            CategoryStatus.MID_CORRECTED
            if _normalize(mid) != _normalize(true_mid)
            else CategoryStatus.NORMALIZED
        )
    else:
        repaired["category_status"] = CategoryStatus.OK
    return repaired


def _canonical_sub(value: str, taxonomy: Taxonomy) -> str | None:
    """小カテゴリの表記ゆれを吸収して正式名を返す。

    Args:
        value: モデルが返した小カテゴリ名。
        taxonomy: カテゴリ体系。

    Returns:
        体系上の正式名。見つからなければ None。
    """
    if taxonomy.mid_of(value) is not None:
        return value

    normalized = _normalize(value)
    for candidate in taxonomy.sub_categories:
        if _normalize(candidate) == normalized:
            return candidate
    return None


def _normalize(text: str) -> str:
    """比較用に正規化する（全角・半角の差と空白を無視する）。

    Args:
        text: 対象文字列。

    Returns:
        正規化した文字列。
    """
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))


def _cap_confidence(scene: dict) -> dict:
    """検証を通らなかったシーンの確信度を下げる。

    Args:
        scene: 対象シーン。

    Returns:
        確信度を抑えたシーン（同じ辞書を返す）。
    """
    if "confidence" in scene:
        scene["confidence"] = min(
            float(scene["confidence"]), INVALID_CONFIDENCE_CAP
        )
    return scene
