"""背景史の書き出しと Java の入力（系列）の照合の試験（JUL-650）。語はすべて架空。"""

from api.eval.background_java import export_series, java_series, match_series


def _doc(work: str, scenes: list, chains: list) -> dict:
    return {"schema_version": 1, "work": work, "scenes": scenes, "chains": chains, "background_stories": []}


def _link(no: int, content=(), method=(), function=(), acceptance=()) -> dict:
    return {"no": no, "categories": {"content": list(content), "method": list(method),
                                     "function": list(function), "acceptance": list(acceptance)}}


SCENES = [{"no": 1, "category": "導入"}, {"no": 2, "category": "転機"}, {"no": 3, "category": ""}]


def test_java_series_splits_lines_cells_and_words() -> None:
    text = "\ufeff甲,乙\t丙、丁\t\n\n戊\n"
    assert java_series(text) == [[frozenset({"甲", "乙"}), frozenset({"丙", "丁"})], [frozenset({"戊"})]]


def test_export_series_unions_scene_category_and_four_majors_per_scene() -> None:
    doc = _doc("作品A", SCENES, [{"id": "c1", "subject": "甲", "scenes": [
        _link(2, content=["出来事"], method=["回想"]),
        _link(1, function=["動機"]),
        _link(2, acceptance=["共感"], content=["出来事"]),
    ]}])
    [series] = export_series(doc)
    assert series.work == "作品A" and series.chain == "c1"
    # シーンの番号の順。同じシーンの行はまとめる
    assert series.scenes == [frozenset({"導入", "動機"}), frozenset({"転機", "出来事", "回想", "共感"})]


def test_export_series_keeps_empty_scenes_in_the_full_variant_only() -> None:
    doc = _doc("作品A", SCENES, [{"id": "c1", "subject": "甲", "scenes": [_link(1, content=["出来事"]), _link(2)]}])
    [series] = export_series(doc)
    assert series.scenes == [frozenset({"導入", "出来事"})]
    assert series.full == [frozenset({"導入", "出来事"}), frozenset({"転機"})]


def test_match_series_counts_each_java_line_once_in_any_order() -> None:
    doc = _doc("作品A", SCENES, [
        {"id": "c1", "subject": "甲", "scenes": [_link(1, content=["出来事"])]},
        {"id": "c2", "subject": "乙", "scenes": [_link(2, method=["回想"])]},
        {"id": "c3", "subject": "丙", "scenes": [_link(1, content=["出来事"])]},
    ])
    java = java_series("転機,回想\n出来事,導入\n別の語\n")
    result = match_series(java, export_series(doc))
    assert result.matched == 2
    assert result.java_total == 3
    assert [(s.work, s.chain) for s in result.unmatched_series] == [("作品A", "c3")]
    assert result.unmatched_java == [[frozenset({"別の語"})]]


def test_match_series_accepts_the_full_variant_with_empty_scenes() -> None:
    doc = _doc("作品A", SCENES, [{"id": "c1", "subject": "甲", "scenes": [_link(1, content=["出来事"]), _link(2)]}])
    result = match_series(java_series("導入,出来事\t転機\n"), export_series(doc))
    assert result.matched == 1


def test_script_reports_counts_without_words(tmp_path, capsys) -> None:
    import json

    from scripts.check_background_java import main

    java = tmp_path / "java.txt"
    java.write_text("導入,出来事\n", encoding="utf-8")
    export = tmp_path / "a.json"
    export.write_text(json.dumps(_doc("作品A", SCENES, [
        {"id": "c1", "subject": "甲", "scenes": [_link(1, content=["出来事"])]},
        {"id": "c2", "subject": "乙", "scenes": [_link(2, content=["秘密の語"])]},
    ]), ensure_ascii=False), encoding="utf-8")
    assert main([str(java), str(export), "--min", "1"]) == 0
    out = capsys.readouterr().out
    assert "一致: 1 / 1 行" in out and "作品A 連鎖 c2" in out
    assert "秘密の語" not in out and "出来事" not in out
    assert main([str(java), str(export), "--min", "2"]) == 1
    assert main([str(tmp_path / "無い.txt"), str(export)]) == 2
