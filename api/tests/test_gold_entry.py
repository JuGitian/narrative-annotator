"""正解の入力シート（シーンごとに1行・panel_ids 列）の読み込みのテスト。

分析者は GAS の「正解の入力シートを作る」で作ったシートに、AI の結果を見ずに
シーンごとの正解を入力し、CSV で書き出す。評価と検査は panel_id ごとの行で
数えるので、読み込むときにコマごとの行へ広げる。
"""

from pathlib import Path

from api.eval.annotation import evaluate, expand_scene_rows, read_gold_table
from api.eval.gold_check import check_gold

SCENE_ROW = {
    "作品": "架空作品", "巻数": "1巻", "タイトル": "第1話", "シーン": "1",
    "主語": "山田", "中カテゴリ": "到来", "小カテゴリ": "初出", "目的語": "",
    "確認済": "TRUE", "panel_ids": "p1-a, p1-b,p2-a",
}


class TestExpandSceneRows:
    def test_one_scene_row_becomes_one_row_per_panel(self) -> None:
        rows = expand_scene_rows([SCENE_ROW])

        assert [row["panel_id"] for row in rows] == ["p1-a", "p1-b", "p2-a"]
        assert all(row["中カテゴリ"] == "到来" for row in rows)
        assert all(row["シーン"] == "1" for row in rows)

    def test_panel_rows_are_left_as_they_are(self) -> None:
        """panels シートの書き出し（panel_id 列あり）は今までどおり読む。"""
        rows = [{"panel_id": "p1-a", "中カテゴリ": "到来"}]

        assert expand_scene_rows(rows) == rows

    def test_scene_without_panels_is_dropped(self) -> None:
        rows = expand_scene_rows([{**SCENE_ROW, "panel_ids": " "}])

        assert rows == []

    def test_original_rows_are_not_changed(self) -> None:
        original = dict(SCENE_ROW)
        expand_scene_rows([original])

        assert original == SCENE_ROW


class TestReadGoldTable:
    def test_reads_the_exported_csv(self, tmp_path: Path) -> None:
        path = tmp_path / "gold.csv"
        path.write_text(
            "巻数,タイトル,シーン,ページ,コマ,主語,中カテゴリ,小カテゴリ,目的語,確認済,備考,作品,panel_ids\n"
            "1巻,第1話,1,4〜5,1〜3,山田,到来,初出,,TRUE,,架空作品,\"p1-a,p1-b,p2-a\"\n",
            encoding="utf-8-sig",
        )

        rows = read_gold_table(path)

        assert len(rows) == 3
        assert rows[0]["panel_id"] == "p1-a"

    def test_check_and_evaluate_use_the_expanded_rows(self) -> None:
        gold = expand_scene_rows([SCENE_ROW])
        pred = [
            {"panel_id": "p1-a", "主語": "山田", "中カテゴリ": "到来", "小カテゴリ": "初出", "目的語": ""},
            {"panel_id": "p1-b", "主語": "山田", "中カテゴリ": "到来", "小カテゴリ": "初出", "目的語": ""},
            {"panel_id": "p2-a", "主語": "山田", "中カテゴリ": "到来", "小カテゴリ": "初出", "目的語": ""},
        ]

        result = check_gold(gold, min_scenes=1)
        assert result.ready
        assert result.scenes == 1
        report = evaluate(gold, pred)
        assert report.fields["中カテゴリ"].accuracy == 1.0
        assert report.fields["中カテゴリ"].n == 1
