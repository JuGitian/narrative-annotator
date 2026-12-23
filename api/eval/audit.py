"""AI の出力（annotation.json）の間違い方を、人手の正解なしで数える。

正解が無くても分かることだけを数える（docs/EVALUATION.md「正解なしの集計」）。

- 体系に合う率（カテゴリ検証が OK・正規化・中カテゴリ補正のもの）
- 体系に合わない小カテゴリの型
  - near_miss: 同じ中カテゴリの語に近い言い間違い（repair の類似補正で直せる型）
  - mid_as_sub: 中カテゴリ名をそのまま小カテゴリに書いた
  - unknown: 体系に無い概念
  - missing: 空
- 主語が「不明」または空のシーン、目的語が空のシーン、確信度の低いシーン

カテゴリが「正しいか」は正解が無いと分からない。ここで出すのは、体系の上で
明らかに直すべきものの量と型だけである。
"""

from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from difflib import SequenceMatcher

from api.annotator.repair import SIMILAR_MIN_RATIO, _normalize
from api.annotator.taxonomy import Taxonomy

# 体系に合っているとみなすカテゴリ検証の結果
_IN_TAXONOMY = {"OK", "正規化", "中カテゴリ補正", "類似補正"}
_UNKNOWN_SUBJECTS = {"", "不明"}
LOW_CONFIDENCE = 0.7

_KIND_LABELS = {
    "near_miss": "体系の語に近い言い間違い",
    "mid_as_sub": "中カテゴリ名をそのまま小カテゴリにした",
    "unknown": "体系に無い概念",
    "missing": "空",
}


@dataclass
class AuditReport:
    """集計の結果。

    Attributes:
        scenes: シーン数。
        status: カテゴリ検証の結果 → シーン数。
        invalid_kinds: 体系に合わない小カテゴリの型 → シーン数。
        subject_unknown: 主語が「不明」または空のシーン数。
        object_empty: 目的語が空のシーン数。
        low_confidence: 確信度が LOW_CONFIDENCE 未満のシーン数。
    """

    scenes: int = 0
    status: dict[str, int] = field(default_factory=dict)
    invalid_kinds: dict[str, int] = field(default_factory=dict)
    subject_unknown: int = 0
    object_empty: int = 0
    low_confidence: int = 0

    @property
    def in_taxonomy_rate(self) -> float | None:
        """体系に合うシーンの割合。シーンが無ければ None。"""
        if not self.scenes:
            return None
        return sum(n for s, n in self.status.items() if s in _IN_TAXONOMY) / self.scenes


def classify_invalid(mid: str, sub: str, taxonomy: Taxonomy) -> str:
    """体系に合わない小カテゴリの型を返す。

    Args:
        mid: モデルが返した中カテゴリ。
        sub: モデルが返した小カテゴリ。
        taxonomy: カテゴリ体系。

    Returns:
        "near_miss" / "mid_as_sub" / "unknown" / "missing"。
    """
    value = _normalize(sub or "")
    if not value:
        return "missing"
    mids = {_normalize(m): m for m in taxonomy.mid_categories}
    if value in mids:
        return "mid_as_sub"
    candidates = taxonomy.subs_of(mids[_normalize(mid)]) if _normalize(mid or "") in mids else []
    best = max(
        (SequenceMatcher(None, value, _normalize(c)).ratio() for c in candidates), default=0.0
    )
    return "near_miss" if best >= SIMILAR_MIN_RATIO else "unknown"


def audit_scenes(scenes: Sequence[Mapping], taxonomy: Taxonomy) -> AuditReport:
    """シーンの一覧を集計する。

    Args:
        scenes: annotation.json の scenes（mid_category・sub_category・
            category_status・subject・object・confidence を持つ）。
        taxonomy: カテゴリ体系。

    Returns:
        集計の結果。
    """
    status: Counter[str] = Counter()
    kinds: Counter[str] = Counter()
    report = AuditReport(scenes=len(scenes))
    for scene in scenes:
        raw = scene.get("category_status", "")
        value = str(getattr(raw, "value", raw) or "")
        status[value] += 1
        if value not in _IN_TAXONOMY:
            kinds[classify_invalid(
                str(scene.get("mid_category") or ""), str(scene.get("sub_category") or ""),
                taxonomy,
            )] += 1
        if _normalize(str(scene.get("subject") or "")) in _UNKNOWN_SUBJECTS:
            report.subject_unknown += 1
        if not _normalize(str(scene.get("object") or "")):
            report.object_empty += 1
        if float(scene.get("confidence") or 0.0) < LOW_CONFIDENCE:
            report.low_confidence += 1
    report.status = dict(status)
    report.invalid_kinds = dict(kinds)
    return report


def _percent(n: int, total: int) -> str:
    return f"{n}（{n / total * 100:.1f}%）" if total else str(n)


def format_audit(report: AuditReport) -> str:
    """人が読むための文にする。"""
    total = report.scenes
    rate = report.in_taxonomy_rate
    lines = [
        f"シーン: {total}",
        f"体系に合う: {'-' if rate is None else f'{rate * 100:.1f}%'}",
        "カテゴリ検証: " + " / ".join(f"{k} {v}" for k, v in sorted(report.status.items())),
    ]
    if report.invalid_kinds:
        lines.append("体系に合わない小カテゴリの型:")
        for kind, n in sorted(report.invalid_kinds.items(), key=lambda kv: -kv[1]):
            lines.append(f"  {_KIND_LABELS.get(kind, kind)}: {_percent(n, total)}")
    lines += [
        f"主語が不明・空: {_percent(report.subject_unknown, total)}",
        f"目的語が空: {_percent(report.object_empty, total)}",
        f"確信度 {LOW_CONFIDENCE} 未満: {_percent(report.low_confidence, total)}",
    ]
    return "\n".join(lines)
