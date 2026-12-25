"""小説の分析のモデル比較の指標（docs/NOVEL_DESIGN.md §5）。

指標は結果を見る前に決めたもの。正解がまだ無いので、次を数える。
  1. 体系に無い語（補正のあとも INVALID のシーン）
  2. 直し（補正）の発生
  3. 人物の表記の揺れ（ある名前が別の名前に含まれる組）
  4. 強いモデルとの一致（シーンの区切りと、段落ごとのカテゴリ）
  5. 人が見るシーンの当たり外れ（判定用の表を作るだけ。判定は人が行う）

行は /annotate-text の応答の paragraphs に、章の題 `_title` を足したもの。
"""

from collections.abc import Mapping, Sequence

from api.annotator.repair import CategoryStatus

# /annotate-text が返す category_status の値（日本語）で数える
REPAIRED_STATUSES = {
    CategoryStatus.NORMALIZED.value, CategoryStatus.MID_CORRECTED.value, CategoryStatus.SIMILAR.value,
}


def _scene_key(row: Mapping) -> tuple:
    return (row.get("_title", ""), row.get("scene"))


def scene_summaries(rows: Sequence[Mapping]) -> list[dict]:
    """シーンごとに1件にまとめる（シーン番号は章ごとに振り直されるので、章と組にする）。

    Returns:
        シーンの順の一覧。先頭の段落の値と、段落の範囲・数を持つ。
    """
    scenes: dict[tuple, dict] = {}
    for row in rows:
        if row.get("scene") is None:
            continue
        key = _scene_key(row)
        if key not in scenes:
            scenes[key] = {**row, "first": row.get("number"), "last": row.get("number"),
                           "paragraphs": 0, "first_id": row.get("paragraph_id")}
        scenes[key]["last"] = row.get("number")
        scenes[key]["paragraphs"] += 1
    return list(scenes.values())


def status_counts(rows: Sequence[Mapping]) -> dict[str, int]:
    """補正の状態をシーン単位で数える（指標 1・2）。"""
    counts = {"scenes": 0, "ok": 0, "repaired": 0, "invalid": 0}
    for scene in scene_summaries(rows):
        counts["scenes"] += 1
        status = scene.get("category_status") or ""
        if status == CategoryStatus.INVALID.value:
            counts["invalid"] += 1
        elif status in REPAIRED_STATUSES:
            counts["repaired"] += 1
        else:
            counts["ok"] += 1
    return counts


def name_variants(names: Sequence[str]) -> list[tuple[str, str]]:
    """ある名前が別の名前に含まれる組を返す（指標 3。「メロス」と「メロス（主人公）」など）。"""
    unique = sorted({name.strip() for name in names if name and name.strip()})
    return sorted(
        (short, long)
        for short in unique
        for long in unique
        if short != long and short in long
    )


def _boundaries(rows: Sequence[Mapping]) -> set[str]:
    """シーンが始まる段落（章の先頭を除く）の集合。"""
    starts: set[str] = set()
    previous: tuple | None = None
    for row in rows:
        key = _scene_key(row)
        if previous is not None and key != previous and key[0] == previous[0]:
            starts.add(str(row.get("paragraph_id")))
        previous = key
    return starts


def boundary_agreement(rows: Sequence[Mapping], reference: Sequence[Mapping]) -> dict[str, float]:
    """シーンの区切りの一致（指標 4）。reference を正とした適合率・再現率・F1。"""
    mine, theirs = _boundaries(rows), _boundaries(reference)
    if not mine and not theirs:
        return {"precision": 1.0, "recall": 1.0, "f1": 1.0}
    hit = len(mine & theirs)
    precision = hit / len(mine) if mine else 0.0
    recall = hit / len(theirs) if theirs else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return {"precision": round(precision, 3), "recall": round(recall, 3), "f1": round(f1, 3)}


def category_agreement(rows: Sequence[Mapping], reference: Sequence[Mapping]) -> dict:
    """段落ごとのカテゴリの一致（指標 4）。両方にある段落だけを比べる。"""
    theirs = {str(row.get("paragraph_id")): row for row in reference}
    pairs = [(row, theirs[str(row.get("paragraph_id"))])
             for row in rows if str(row.get("paragraph_id")) in theirs]
    if not pairs:
        return {"paragraphs": 0, "mid": 0.0, "mid_sub": 0.0}
    mid = sum(a.get("mid_category") == b.get("mid_category") for a, b in pairs)
    both = sum(
        a.get("mid_category") == b.get("mid_category")
        and a.get("sub_category") == b.get("sub_category")
        for a, b in pairs
    )
    return {"paragraphs": len(pairs), "mid": round(mid / len(pairs), 3),
            "mid_sub": round(both / len(pairs), 3)}


def judge_rows(by_model: Mapping[str, Sequence[Mapping]], texts: Mapping[str, str]) -> list[dict]:
    """人が当たり外れを付ける表（指標 5）。モデルごと・シーンごとに1行。

    Args:
        by_model: モデル名 → 行。
        texts: paragraph_id → 本文（冒頭を見せるため）。
    """
    out = []
    for model, rows in by_model.items():
        for scene in scene_summaries(rows):
            out.append({
                "モデル": model, "章": scene.get("_title", ""), "シーン": scene.get("scene"),
                "段落": f"{scene['first']}〜{scene['last']}",
                "冒頭": texts.get(str(scene["first_id"]), "")[:40],
                "中カテゴリ": scene.get("mid_category", ""), "小カテゴリ": scene.get("sub_category", ""),
                "あらすじ": scene.get("summary", ""), "当たり": "",
            })
    return out
