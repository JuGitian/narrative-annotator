"""背景史の書き出し（BHG の JSON）から系列を作り、Java の入力と照合する（JUL-650）。

Java の入力は 1 行が 1 連鎖で、タブで区切った 1 欄が 1 シーン。
1 シーンの欄は「そのシーンの物語の中カテゴリ」と「4 要素の大カテゴリ」を「,」で並べたもの。
書き出しから同じ形を作り、行ごとに一致するかを数える。並び順に頼らず、同じ系列の行を 1 つずつ割り当てる。
"""

from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass, field

ELEMENTS = ("content", "method", "function", "acceptance")
_WORD_SEPARATOR = re.compile(r"[,、，]")

Scene = frozenset[str]
Series = list[Scene]


def _words(text: str) -> list[str]:
    """「,」「、」「，」で区切った語（空は除く）。"""
    return [word.strip() for word in _WORD_SEPARATOR.split(text) if word.strip()]


def java_series(text: str) -> list[Series]:
    """Java の入力の文字を系列の並びにする。空の行・空の欄は飛ばす。

    Args:
        text: Java の入力ファイルの中身。

    Returns:
        行ごとの系列。系列はシーンごとの語の集合の並び。
    """
    lines = text.lstrip("\ufeff").splitlines()
    return [
        [frozenset(_words(cell)) for cell in line.split("\t") if cell.strip()]
        for line in lines
        if line.strip()
    ]


@dataclass(frozen=True)
class ExportSeries:
    """書き出しの 1 連鎖から作った系列。

    Attributes:
        work: 作品名。
        chain: 連鎖 ID。
        scenes: 4 要素の大カテゴリが 1 つも無いシーンを除いた系列。
        full: そのようなシーンも残した系列。
    """

    work: str
    chain: str
    scenes: Series
    full: Series


def export_series(doc: dict) -> list[ExportSeries]:
    """書き出しの文書（1 作品）から、連鎖ごとの系列を作る。

    同じシーンの行は 1 つにまとめ、シーンの番号の順に並べる。

    Args:
        doc: backgroundExportDocument が作る文書（schema_version 1）。

    Returns:
        連鎖の並びの順の系列。
    """
    story = {int(scene["no"]): str(scene.get("category") or "").strip() for scene in doc.get("scenes", [])}
    result: list[ExportSeries] = []
    for chain in doc.get("chains", []):
        by_scene: dict[int, set[str]] = {}
        for link in chain.get("scenes", []):
            words = by_scene.setdefault(int(link["no"]), set())
            categories = link.get("categories") or {}
            for element in ELEMENTS:
                words.update(word.strip() for word in categories.get(element, []) if word.strip())
        full: Series = []
        scenes: Series = []
        for no in sorted(by_scene):
            majors = by_scene[no]
            scene = frozenset(majors | ({story[no]} if story.get(no) else set()))
            full.append(scene)
            if majors:
                scenes.append(scene)
        result.append(ExportSeries(str(doc.get("work", "")), str(chain.get("id", "")), scenes, full))
    return result


@dataclass
class MatchResult:
    """照合の結果。

    Attributes:
        matched: 一致した Java の行の数。
        java_total: Java の行の数。
        unmatched_series: どの行とも一致しなかった書き出しの系列。
        unmatched_java: どの系列とも一致しなかった Java の行。
    """

    matched: int
    java_total: int
    unmatched_series: list[ExportSeries] = field(default_factory=list)
    unmatched_java: list[Series] = field(default_factory=list)


def match_series(java: list[Series], series: list[ExportSeries]) -> MatchResult:
    """Java の行と書き出しの系列を、同じ形どうしで 1 つずつ割り当てる。

    大カテゴリの無いシーンを除いた形と残した形の、どちらかが同じなら一致とする。

    Args:
        java: java_series の結果。
        series: export_series の結果（作品をまたいでつなげてよい）。

    Returns:
        照合の結果。
    """
    remaining = Counter(tuple(line) for line in java)
    matched = 0
    unmatched: list[ExportSeries] = []
    for item in series:
        for candidate in (tuple(item.scenes), tuple(item.full)):
            if remaining[candidate] > 0:
                remaining[candidate] -= 1
                matched += 1
                break
        else:
            unmatched.append(item)
    left: list[Series] = []
    for line in java:
        key = tuple(line)
        if remaining[key] > 0:
            remaining[key] -= 1
            left.append(list(line))
    return MatchResult(matched, len(java), unmatched, left)
