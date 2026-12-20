"""シーン単位のアノテーションをコマ単位に展開する。

シートは 1コマ = 1行 なので、シーン単位の項目（主語・中/小カテゴリ・
目的語・シーンの登場人物・シーンの感情）は同一シーンの全コマに複製する
（docs/IMPLEMENTATION_PLAN.md §1.1）。コマ単位の項目（コマの登場人物・
コマの感情）はコマごとに異なる。

どのシーンにも割り当てられなかったコマも空の行として返す。シートの行と
1対1に保たないと、書き戻すときに行がずれるため。
"""

from collections.abc import Sequence
from dataclasses import dataclass

from api.annotator.emotion import EmotionTaxonomy, repair_emotions
from api.annotator.repair import repair_scene_categories
from api.annotator.taxonomy import Taxonomy


@dataclass(frozen=True)
class PanelRef:
    """シートが持つコマの識別情報。

    Attributes:
        panel_id: コマの不変キー。書き戻しの照合に使う。
        koma: 巻全体で一意なコマ番号。画像に焼き込み、モデルに参照させる。
        page: ページ番号。
    """

    panel_id: str
    koma: int
    page: int


def expand_scenes_to_panels(
    scenes: Sequence[dict],
    panels: Sequence[PanelRef],
    taxonomy: Taxonomy,
    emotions: EmotionTaxonomy | None = None,
    characters: Sequence[str] | None = None,
) -> list[dict]:
    """シーン単位の結果をコマ単位に展開する。

    Args:
        scenes: モデルが返したシーン（panel_numbers にコマ番号を持つ）。
        panels: 対象のコマ一覧（シートの行順）。
        taxonomy: カテゴリ体系。検証・補正に使う。
        emotions: 感情の体系。省略時は感情を書かない。
        characters: これまでに確定している人物名。表記を寄せるのに使う。

    Returns:
        panels と同じ順・同じ長さの、コマ単位のアノテーション。
    """
    emotion_taxonomy = emotions or EmotionTaxonomy.from_dict({"emotions": []})
    roster = list(characters or ())

    # コマ番号 → そのコマが属するシーン / そのコマ固有の値
    by_koma: dict[int, dict] = {}
    panel_values: dict[int, dict] = {}
    known_koma = {panel.koma for panel in panels}

    for scene in scenes:
        repaired = repair_scene_categories(scene, taxonomy)
        repaired["scene_characters"] = _join_names(scene.get("characters"))
        repaired["scene_emotions"] = repair_emotions(
            scene.get("emotions"), emotion_taxonomy, roster
        )

        for number in scene.get("panel_numbers") or []:
            try:
                koma = int(number)
            except (TypeError, ValueError):
                continue
            # 存在しないコマ番号を返してくることがあるため無視する
            if koma in known_koma:
                by_koma[koma] = repaired

        _collect_panel_values(
            scene, known_koma, emotion_taxonomy, roster, panel_values
        )

    return [
        _panel_row(panel, by_koma.get(panel.koma), panel_values.get(panel.koma))
        for panel in panels
    ]


def _join_names(names: Sequence[str] | None) -> str:
    """人物名を「,」で連結する。空と重複は落とす。"""
    seen: set[str] = set()
    result: list[str] = []
    for name in names or ():
        text = str(name or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        result.append(text)
    return ",".join(result)


def _collect_panel_values(
    scene: dict,
    known_koma: set[int],
    emotions: EmotionTaxonomy,
    roster: Sequence[str],
    into: dict[int, dict],
) -> None:
    """コマ単位の値（コマの登場人物・コマの感情）を集める。

    存在しないコマ番号を返してくることがあるため、シートが持つコマだけを拾う。

    Args:
        scene: モデルが返したシーン。
        known_koma: シートが持つコマ番号。
        emotions: 感情の体系。
        roster: 人物名の名簿。
        into: 集約先（コマ番号 → 値）。更新される。
    """
    for entry in scene.get("panel_characters") or ():
        koma = _as_koma(entry.get("panel"))
        if koma is None or koma not in known_koma:
            continue
        into.setdefault(koma, {})["panel_characters"] = _join_names(
            entry.get("characters")
        )

    for entry in scene.get("panel_emotions") or ():
        koma = _as_koma(entry.get("panel"))
        if koma is None or koma not in known_koma:
            continue
        into.setdefault(koma, {})["panel_emotions"] = repair_emotions(
            entry.get("emotions"), emotions, roster
        )


def _as_koma(value: object) -> int | None:
    """コマ番号を整数にする。数値でなければ None。"""
    try:
        return int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def _panel_row(
    panel: PanelRef, scene: dict | None, panel_values: dict | None
) -> dict:
    """1コマ分の書き戻し用データを作る。

    Args:
        panel: 対象のコマ。
        scene: そのコマが属するシーン。未割り当てなら None。
        panel_values: そのコマ固有の値。無ければ None。

    Returns:
        シートに書き戻す値の辞書。
    """
    values = panel_values or {}
    if scene is None:
        # 割り当て漏れも行として返す（シートの行と1対1に保つため）
        return {
            "panel_id": panel.panel_id,
            "koma": panel.koma,
            "page": panel.page,
            "scene": None,
            "subject": "",
            "mid_category": "",
            "sub_category": "",
            "object": "",
            "summary": "",
            "reason": "",
            "confidence": None,
            "category_status": "",
            "scene_characters": "",
            "panel_characters": "",
            "scene_emotions": "",
            "panel_emotions": "",
        }

    status = scene.get("category_status")
    return {
        "panel_id": panel.panel_id,
        "koma": panel.koma,
        "page": panel.page,
        "scene": scene.get("scene"),
        "subject": scene.get("subject", ""),
        "mid_category": scene.get("mid_category", ""),
        "sub_category": scene.get("sub_category", ""),
        "object": scene.get("object", ""),
        "summary": scene.get("summary", ""),
        "reason": scene.get("reason", ""),
        "confidence": scene.get("confidence"),
        "category_status": getattr(status, "value", status) or "",
        # シーン単位はそのシーンの全コマに複製、コマ単位はコマごとに入れる
        "scene_characters": scene.get("scene_characters", ""),
        "panel_characters": values.get("panel_characters", ""),
        "scene_emotions": scene.get("scene_emotions", ""),
        "panel_emotions": values.get("panel_emotions", ""),
    }
