"""AI の記録と、分析者が直したシートの値の比較（api/eval/ai_human.py）のテスト。

データはすべて架空の短い値。
"""

import json
from pathlib import Path

import pytest

from api.eval.ai_human import (
    compare_ai_human,
    format_report,
    latest_records,
    sheet_units,
)
from scripts.compare_ai_human import main


def _log(kind: str, records: list[dict]) -> dict:
    return {"format": "narrative-annotator-ai-log", "version": 1, "kind": kind,
            "work": "架空", "started_at": "2026-12-25T00:00:00Z", "records": records}


def _rec(id_: str, scene: int, mid: str = "導入", sub: str = "日常", subject: str = "甲",
         at: str = "2026-12-25T00:00:00Z", **extra) -> dict:
    return {"id": id_, "scene": scene, "subject": subject, "mid_category": mid,
            "sub_category": sub, "object": "", "scene_characters": "甲,乙",
            "at": at, **extra}


def _panel_row(id_: str, scene: str, mid: str = "導入", sub: str = "日常", subject: str = "甲",
               title: str = "第1話", deleted: str = "FALSE", characters: str = "甲,乙") -> dict:
    return {"巻数": "1", "タイトル": title, "シーン": scene, "ページ": "1", "コマ": "1",
            "主語": subject, "中カテゴリ": mid, "小カテゴリ": sub, "目的語": "",
            "シーンの登場人物": characters, "panel_id": id_, "deleted": deleted, "作品": "架空"}


class TestLatestRecords:
    def test_同じ_ID_は_at_が新しい行を使う(self):
        old = _log("panels", [_rec("p1", 1, mid="導入", at="2026-12-25T00:00:00Z")])
        new = _log("panels", [_rec("p1", 1, mid="展開", at="2026-12-25T03:00:00Z")])
        records = latest_records([new, old])
        assert records["p1"]["mid_category"] == "展開"

    def test_形式の違う記録は_ValueError(self):
        with pytest.raises(ValueError):
            latest_records([{"format": "other", "records": []}])

    def test_種類の違う記録を混ぜると_ValueError(self):
        with pytest.raises(ValueError):
            latest_records([_log("panels", []), _log("paragraphs", [])])


class TestSheetUnits:
    def test_漫画のシートは_panel_id_で読み_削除した行を除く(self):
        units = sheet_units([_panel_row("p1", "1"), _panel_row("p2", "1", deleted="TRUE")], "panels")
        assert [u["id"] for u in units] == ["p1"]
        assert units[0]["mid_category"] == "導入"
        assert units[0]["title"] == "第1話"

    def test_小説のシートは_paragraph_id_と段落の列で読む(self):
        row = {"タイトル": "一", "シーン": "2", "主語": "甲", "中カテゴリ": "導入",
               "小カテゴリ": "日常", "目的語": "", "シーンの登場人物": "甲",
               "段落の登場人物": "乙", "paragraph_id": "tabc", "deleted": "", "作品": "架空"}
        units = sheet_units([row], "paragraphs")
        assert units[0]["id"] == "tabc"
        assert units[0]["unit_characters"] == "乙"

    def test_ID_の列が無ければ_ValueError(self):
        with pytest.raises(ValueError):
            sheet_units([{"シーン": "1"}], "panels")


class TestCompare:
    def test_行の突き合わせと項目ごとの一致率(self):
        records = latest_records([_log("panels", [
            _rec("p1", 1), _rec("p2", 1), _rec("p3", 2, mid="展開", sub="対立"),
            _rec("p9", 3),  # シートに無い
        ])])
        units = sheet_units([
            _panel_row("p1", "1"),
            _panel_row("p2", "1", sub="回想"),                   # 小だけ直した
            _panel_row("p3", "2", mid="山場", sub="対決"),       # 中も直した
            _panel_row("p4", "2"),                                # AI の記録に無い
        ], "panels")
        result = compare_ai_human(records, units)
        assert result["matched"] == 3
        assert result["ai_only"] == 1
        assert result["sheet_only"] == 1
        assert result["fields"]["mid_category"] == {"compared": 3, "agree": 2, "rate": 0.667, "blank": 0}
        assert result["mid_sub"]["rate"] == pytest.approx(0.333, abs=1e-3)

    def test_人の値が空の項目は数えず_件数だけ出す(self):
        records = latest_records([_log("panels", [_rec("p1", 1, subject="甲"), _rec("p2", 1, subject="甲")])])
        units = sheet_units([_panel_row("p1", "1", subject=""), _panel_row("p2", "1", subject="乙")], "panels")
        subject = compare_ai_human(records, units)["fields"]["subject"]
        assert subject == {"compared": 1, "agree": 0, "rate": 0.0, "blank": 1}

    def test_登場人物は並びと空白を無視して比べる(self):
        records = latest_records([_log("panels", [_rec("p1", 1)])])
        units = sheet_units([_panel_row("p1", "1", characters=" 乙 , 甲")], "panels")
        assert compare_ai_human(records, units)["fields"]["scene_characters"]["agree"] == 1

    def test_区切りは番号ではなく位置で比べる(self):
        # AI は振り直す前の番号（5,5,6）、シートは振り直した後（1,1,2）。区切りの位置は同じ
        records = latest_records([_log("panels", [_rec("p1", 5), _rec("p2", 5), _rec("p3", 6)])])
        units = sheet_units([_panel_row("p1", "1"), _panel_row("p2", "1"), _panel_row("p3", "2")], "panels")
        assert compare_ai_human(records, units)["boundary"]["f1"] == 1.0

    def test_人が区切りを足すと再現率が下がる(self):
        records = latest_records([_log("panels", [_rec("p1", 1), _rec("p2", 1), _rec("p3", 1)])])
        units = sheet_units([_panel_row("p1", "1"), _panel_row("p2", "2"), _panel_row("p3", "2")], "panels")
        boundary = compare_ai_human(records, units)["boundary"]
        assert boundary["recall"] == 0.0

    def test_直された所の一覧(self):
        records = latest_records([_log("panels", [_rec("p1", 1), _rec("p2", 1)])])
        units = sheet_units([_panel_row("p1", "1"), _panel_row("p2", "1", mid="展開")], "panels")
        corrections = compare_ai_human(records, units)["corrections"]
        assert corrections == [{"id": "p2", "field": "mid_category", "ai": "導入", "human": "展開"}]

    def test_突き合わせが0件でも落ちない(self):
        result = compare_ai_human({}, sheet_units([_panel_row("p1", "1")], "panels"))
        assert result["matched"] == 0
        assert result["fields"]["mid_category"]["rate"] == 0.0
        assert "突き合わせ" in format_report(result)


class TestCli:
    def test_記録とシートの_CSV_から報告と直しの_TSV_を出す(self, tmp_path: Path, capsys):
        log = tmp_path / "ai_panels_20261225-000000Z.json"
        log.write_text(json.dumps(_log("panels", [_rec("p1", 1), _rec("p2", 1)]), ensure_ascii=False),
                       encoding="utf-8")
        header = ["巻数", "タイトル", "シーン", "主語", "中カテゴリ", "小カテゴリ", "目的語",
                  "シーンの登場人物", "panel_id", "deleted"]
        lines = [",".join(header),
                 "1,第1話,1,甲,導入,日常,,\"甲,乙\",p1,FALSE",
                 "1,第1話,1,甲,展開,日常,,\"甲,乙\",p2,FALSE"]
        sheet = tmp_path / "panels.csv"
        sheet.write_text("\n".join(lines) + "\n", encoding="utf-8")
        out = tmp_path / "corrections.tsv"

        code = main([str(sheet), str(log), "--corrections", str(out)])

        assert code == 0
        assert "中カテゴリ" in capsys.readouterr().out
        tsv = out.read_text(encoding="utf-8").splitlines()
        assert tsv[0].split("\t") == ["id", "項目", "AI の値", "人の値"]
        assert tsv[1].split("\t") == ["p2", "中カテゴリ", "導入", "展開"]

    def test_読めない記録は終了コード_2(self, tmp_path: Path):
        log = tmp_path / "bad.json"
        log.write_text("{", encoding="utf-8")
        sheet = tmp_path / "panels.csv"
        sheet.write_text("panel_id\np1\n", encoding="utf-8")
        assert main([str(sheet), str(log)]) == 2
