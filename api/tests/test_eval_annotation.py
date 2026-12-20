"""AI アノテーションの評価（docs/PHASE2_DESIGN.md §5・docs/EVALUATION.md）のテスト。

実データ（漫画・研究室のアノテーション）はリポジトリに含めないため、
架空の作品・人物・カテゴリ体系のフィクスチャで確かめる。
"""

import json
import subprocess
import sys
from pathlib import Path

import pytest

from api.annotator.taxonomy import Taxonomy
from api.eval.annotation import (
    agreement_rate,
    cohen_kappa,
    evaluate,
    format_report,
    parse_table,
    read_table,
)

FIXTURES = Path(__file__).parent / "fixtures"
REPO_ROOT = Path(__file__).resolve().parents[2]

HEADER = "panel_id,作品,巻数,シーン,主語,中カテゴリ,小カテゴリ,目的語,確認済,deleted"


def rows(*lines: str, header: str = HEADER) -> list[dict[str, str]]:
    """CSV の行からテスト用の行（見出し → 値）を作る。"""
    return parse_table("\n".join([header, *lines]), delimiter=",")


@pytest.fixture()
def taxonomy() -> Taxonomy:
    return Taxonomy.load(FIXTURES / "eval_taxonomy.json")


# ---------------------------------------------------------------------------
# Cohen's κ と一致率（手計算できる小さな例）
# ---------------------------------------------------------------------------


class TestCohenKappa:
    def test_perfect_agreement_is_one(self) -> None:
        assert cohen_kappa(["A", "B", "C", "A"], ["A", "B", "C", "A"]) == pytest.approx(1.0)

    def test_chance_level_agreement_is_zero(self) -> None:
        # po = 0.5, pe = 0.5*0.5 + 0.5*0.5 = 0.5 → κ = 0
        assert cohen_kappa(["A", "A", "B", "B"], ["A", "B", "A", "B"]) == pytest.approx(0.0)

    def test_hand_computed_example(self) -> None:
        # po = 3/4, pe = 3/4*2/4 + 1/4*2/4 = 1/2 → κ = (3/4-1/2)/(1/2) = 0.5
        assert cohen_kappa(["A", "A", "A", "B"], ["A", "A", "B", "B"]) == pytest.approx(0.5)

    def test_systematic_disagreement_is_negative(self) -> None:
        # po = 0, pe = 0.5 → κ = -1
        assert cohen_kappa(["A", "B"], ["B", "A"]) == pytest.approx(-1.0)

    def test_undefined_when_only_one_label_exists(self) -> None:
        # pe = 1 で分母が 0。1 と言い切ると「偶然でも一致する」状況を見逃す
        assert cohen_kappa(["A", "A"], ["A", "A"]) is None

    def test_undefined_for_empty_input(self) -> None:
        assert cohen_kappa([], []) is None

    def test_rejects_length_mismatch(self) -> None:
        with pytest.raises(ValueError):
            cohen_kappa(["A"], ["A", "B"])


class TestAgreementRate:
    def test_counts_exact_matches(self) -> None:
        assert agreement_rate(["A", "B", "C"], ["A", "X", "C"]) == pytest.approx(2 / 3)

    def test_empty_is_none(self) -> None:
        assert agreement_rate([], []) is None


# ---------------------------------------------------------------------------
# 入力の読み込み（見出しで読む）
# ---------------------------------------------------------------------------


class TestReadTable:
    def test_reads_csv_by_header(self) -> None:
        table = read_table(FIXTURES / "eval_gold.csv")
        assert table[0]["panel_id"] == "p001"
        assert table[0]["中カテゴリ"] == "到来"

    def test_reads_tsv_by_extension(self) -> None:
        table = read_table(FIXTURES / "eval_pred.tsv")
        assert table[0]["panel_id"] == "p002"
        assert table[0]["小カテゴリ"] == "初出"

    def test_strips_bom(self) -> None:
        table = parse_table("﻿panel_id,主語\np1,山田", delimiter=",")
        assert table == [{"panel_id": "p1", "主語": "山田"}]


# ---------------------------------------------------------------------------
# 突き合わせと集計
# ---------------------------------------------------------------------------


class TestMatchingByPanelId:
    def test_row_order_does_not_matter(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,TRUE,FALSE",
        )
        pred = rows(
            "p2,作,1,2,佐藤,離脱,消失,,,FALSE",
            "p1,作,1,1,山田,到来,初出,,,FALSE",
        )
        report = evaluate(gold, pred, unit="panel")
        assert report.fields["中カテゴリ"].accuracy == pytest.approx(1.0)
        assert report.counts["matched_panels"] == 2

    def test_counts_panels_on_one_side_only(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,TRUE,FALSE",
        )
        pred = rows(
            "p1,作,1,1,山田,到来,初出,,,FALSE",
            "p9,作,1,9,山田,到来,初出,,,FALSE",
        )
        report = evaluate(gold, pred, unit="panel")
        assert report.counts["gold_only_panels"] == 1
        assert report.counts["pred_only_panels"] == 1
        # 片方にしか無いコマは一致率の分母に入れない（カバー率で別に見る）
        assert report.fields["中カテゴリ"].n == 1

    def test_excludes_unchecked_gold_rows_by_default(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,FALSE,FALSE",
        )
        pred = rows(
            "p1,作,1,1,山田,到来,初出,,,FALSE",
            "p2,作,1,2,佐藤,到来,初出,,,FALSE",
        )
        report = evaluate(gold, pred, unit="panel")
        assert report.counts["gold_unchecked"] == 1
        assert report.fields["中カテゴリ"].n == 1

        everything = evaluate(gold, pred, unit="panel", require_checked=False)
        assert everything.fields["中カテゴリ"].n == 2

    def test_require_checked_needs_the_column(self) -> None:
        gold = rows("p1,作,1,1,山田,到来,初出,", header="panel_id,作品,巻数,シーン,主語,中カテゴリ,小カテゴリ,目的語")
        with pytest.raises(ValueError, match="確認済"):
            evaluate(gold, gold, unit="panel")

    def test_excludes_logically_deleted_rows(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,TRUE,TRUE",
        )
        pred = rows(
            "p1,作,1,1,山田,到来,初出,,,FALSE",
            "p2,作,1,2,佐藤,到来,初出,,,FALSE",
        )
        report = evaluate(gold, pred, unit="panel")
        assert report.counts["gold_deleted"] == 1
        assert report.fields["中カテゴリ"].n == 1

    def test_counts_duplicate_and_missing_panel_ids(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            ",作,1,1,山田,到来,初出,,TRUE,FALSE",
        )
        pred = rows("p1,作,1,1,山田,到来,初出,,,FALSE")
        report = evaluate(gold, pred, unit="panel")
        assert report.counts["gold_duplicate_panel_ids"] == 1
        assert report.counts["gold_missing_panel_id"] == 1
        assert report.fields["中カテゴリ"].n == 1

    def test_missing_required_column_is_an_error(self) -> None:
        gold = rows("p1,作,1,1,山田,到来,初出,,TRUE,FALSE")
        pred = parse_table("panel_id,主語\np1,山田", delimiter=",")
        with pytest.raises(ValueError, match="中カテゴリ"):
            evaluate(gold, pred, unit="panel")


class TestMissingAndOutOfTaxonomy:
    def test_empty_gold_is_excluded_and_counted(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,,初出,,TRUE,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,TRUE,FALSE",
        )
        pred = rows(
            "p1,作,1,1,山田,到来,初出,,,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,,FALSE",
        )
        field = evaluate(gold, pred, unit="panel").fields["中カテゴリ"]
        assert field.gold_missing == 1
        assert field.n == 1

    def test_empty_prediction_counts_as_disagreement(self) -> None:
        gold = rows("p1,作,1,1,山田,到来,初出,,TRUE,FALSE")
        pred = rows("p1,作,1,1,山田,,初出,,,FALSE")
        field = evaluate(gold, pred, unit="panel").fields["中カテゴリ"]
        assert field.pred_missing == 1
        assert field.n == 1
        assert field.accuracy == pytest.approx(0.0)

    def test_empty_object_is_a_valid_answer(self) -> None:
        # 目的語は「無し」があり得るため、空どうしは一致として数える
        gold = rows("p1,作,1,1,山田,到来,初出,,TRUE,FALSE")
        pred = rows("p1,作,1,1,山田,到来,初出,,,FALSE")
        field = evaluate(gold, pred, unit="panel").fields["目的語"]
        assert field.n == 1
        assert field.accuracy == pytest.approx(1.0)
        assert field.gold_missing == 0

    def test_out_of_taxonomy_values(self, taxonomy: Taxonomy) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,2,佐藤,謎カテ,消失,,TRUE,FALSE",
        )
        pred = rows(
            "p1,作,1,1,山田,葛藤,初出,,,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,,FALSE",
        )
        field = evaluate(gold, pred, unit="panel", taxonomy=taxonomy).fields["中カテゴリ"]
        # 正解側の体系外は正解として使えないので除外、予測側の体系外は不一致
        assert field.gold_out_of_taxonomy == 1
        assert field.pred_out_of_taxonomy == 1
        assert field.n == 1
        assert field.accuracy == pytest.approx(0.0)

    def test_counts_invalid_mid_sub_pairs_in_prediction(self, taxonomy: Taxonomy) -> None:
        gold = rows("p1,作,1,1,山田,到来,初出,,TRUE,FALSE")
        pred = rows("p1,作,1,1,山田,到来,消失,,,FALSE")
        report = evaluate(gold, pred, unit="panel", taxonomy=taxonomy)
        assert report.counts["pred_invalid_pair"] == 1

    def test_without_taxonomy_out_of_taxonomy_is_unknown(self) -> None:
        gold = rows("p1,作,1,1,山田,到来,初出,,TRUE,FALSE")
        field = evaluate(gold, gold, unit="panel").fields["中カテゴリ"]
        assert field.gold_out_of_taxonomy is None


class TestNormalization:
    def test_whitespace_and_width_are_normalized(self) -> None:
        gold = rows("p1,作,1,1,山田,到来,初出,,TRUE,FALSE")
        pred = rows("p1,作,1,1, 山田　,到来,初出,,,FALSE")
        assert evaluate(gold, pred, unit="panel").fields["主語"].accuracy == pytest.approx(1.0)

    def test_aliases_are_resolved_for_people(self) -> None:
        gold = rows("p1,作,1,1,山田太郎,到来,初出,佐藤花子,TRUE,FALSE")
        pred = rows("p1,作,1,1,山田,到来,初出,花子,,FALSE")
        report = evaluate(
            gold, pred, unit="panel", aliases={"山田": "山田太郎", "花子": "佐藤花子"}
        )
        assert report.fields["主語"].accuracy == pytest.approx(1.0)
        assert report.fields["目的語"].accuracy == pytest.approx(1.0)


# ---------------------------------------------------------------------------
# シーン単位の集計
# ---------------------------------------------------------------------------


class TestSceneUnit:
    def test_scene_counts_once_regardless_of_panel_count(self) -> None:
        # 5コマのシーンと1コマのシーン。コマ単位だと大きいシーンが5倍効く
        gold = rows(
            *[f"a{i},作,1,1,山田,到来,初出,,TRUE,FALSE" for i in range(5)],
            "b0,作,1,2,佐藤,離脱,消失,,TRUE,FALSE",
        )
        pred = rows(
            *[f"a{i},作,1,1,山田,到来,初出,,,FALSE" for i in range(5)],
            "b0,作,1,2,佐藤,到来,初出,,,FALSE",
        )
        scene = evaluate(gold, pred, unit="scene").fields["中カテゴリ"]
        panel = evaluate(gold, pred, unit="panel").fields["中カテゴリ"]
        assert scene.n == 2
        assert scene.accuracy == pytest.approx(0.5)
        assert panel.n == 6
        assert panel.accuracy == pytest.approx(5 / 6)

    def test_same_scene_number_in_other_volume_is_another_scene(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,2,1,佐藤,離脱,消失,,TRUE,FALSE",
        )
        report = evaluate(gold, gold, unit="scene")
        assert report.fields["中カテゴリ"].n == 2

    def test_same_scene_number_in_other_chapter_is_another_scene(self) -> None:
        # シーン番号は話ごとに 1 から振り直す。同じ巻の第1話シーン1と
        # 第2話シーン1は別のシーン（README「シーンの単位と番号」）
        header = "panel_id,作品,巻数,タイトル,シーン,主語,中カテゴリ,小カテゴリ,目的語,確認済,deleted"
        gold = rows(
            "p1,作,1,第1話,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,第1話,1,山田,到来,初出,,TRUE,FALSE",
            "p3,作,1,第2話,1,佐藤,離脱,消失,,TRUE,FALSE",
            header=header,
        )
        pred = rows(
            "p1,作,1,第1話,1,山田,到来,初出,,,FALSE",
            "p2,作,1,第1話,1,山田,到来,初出,,,FALSE",
            "p3,作,1,第2話,1,佐藤,離脱,消失,,,FALSE",
            header=header,
        )
        report = evaluate(gold, pred, unit="scene")
        assert report.counts["units"] == 2
        mid = report.fields["中カテゴリ"]
        assert mid.n == 2
        # 合わさると多数決で「到来」にまとまり、ばらつきとして数えられてしまう
        assert mid.gold_inconsistent == 0
        assert mid.accuracy == pytest.approx(1.0)

    def test_inconsistent_values_within_scene_are_counted(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p3,作,1,1,山田,離脱,初出,,TRUE,FALSE",
        )
        pred = rows(
            "p1,作,1,1,山田,到来,初出,,,FALSE",
            "p2,作,1,1,山田,離脱,初出,,,FALSE",
            "p3,作,1,1,山田,到来,初出,,,FALSE",
        )
        field = evaluate(gold, pred, unit="scene").fields["中カテゴリ"]
        assert field.gold_inconsistent == 1
        assert field.pred_inconsistent == 1
        # 多数決で 出現 どうし → 一致
        assert field.accuracy == pytest.approx(1.0)

    def test_gold_rows_without_scene_are_excluded_and_counted(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,,佐藤,離脱,消失,,TRUE,FALSE",
        )
        report = evaluate(gold, gold, unit="scene")
        assert report.counts["gold_without_scene"] == 1
        assert report.fields["中カテゴリ"].n == 1

    def test_scene_without_any_prediction_is_counted(self) -> None:
        gold = rows(
            "p1,作,1,1,山田,到来,初出,,TRUE,FALSE",
            "p2,作,1,2,佐藤,離脱,消失,,TRUE,FALSE",
        )
        pred = rows("p1,作,1,1,山田,到来,初出,,,FALSE")
        report = evaluate(gold, pred, unit="scene")
        assert report.counts["units_without_prediction"] == 1
        assert report.counts["units"] == 1

    def test_unknown_unit_is_rejected(self) -> None:
        gold = rows("p1,作,1,1,山田,到来,初出,,TRUE,FALSE")
        with pytest.raises(ValueError):
            evaluate(gold, gold, unit="page")


# ---------------------------------------------------------------------------
# フィクスチャでの通し（期待値は docs/EVALUATION.md の例と同じ）
# ---------------------------------------------------------------------------


class TestFixtureEndToEnd:
    def test_scene_level_scores(self, taxonomy: Taxonomy) -> None:
        gold = read_table(FIXTURES / "eval_gold.csv")
        pred = read_table(FIXTURES / "eval_pred.tsv")
        report = evaluate(gold, pred, unit="scene", taxonomy=taxonomy)

        assert report.counts["gold_unchecked"] == 1
        assert report.counts["gold_deleted"] == 1
        assert report.counts["pred_only_panels"] == 1
        assert report.counts["units"] == 3

        mid = report.fields["中カテゴリ"]
        assert mid.accuracy == pytest.approx(2 / 3)
        # gold [到来,衝突,離脱] / pred [到来,衝突,到来]: po=2/3, pe=1/3 → κ=0.5
        assert mid.kappa == pytest.approx(0.5)
        assert report.fields["小カテゴリ"].accuracy == pytest.approx(1 / 3)
        assert report.fields["主語"].accuracy == pytest.approx(1.0)
        assert report.fields["主語"].kappa is None
        assert report.fields["目的語"].accuracy == pytest.approx(2 / 3)

    def test_report_is_json_serializable_and_readable(self, taxonomy: Taxonomy) -> None:
        gold = read_table(FIXTURES / "eval_gold.csv")
        pred = read_table(FIXTURES / "eval_pred.tsv")
        report = evaluate(gold, pred, unit="scene", taxonomy=taxonomy)

        data = json.loads(json.dumps(report.to_dict(), ensure_ascii=False))
        assert data["unit"] == "scene"
        assert data["fields"]["中カテゴリ"]["kappa"] == pytest.approx(0.5)
        assert data["counts"]["matched_panels"] == 5

        text = format_report(report)
        assert "中カテゴリ" in text
        assert "0.500" in text


class TestCli:
    def test_cli_prints_table_and_writes_json(self, tmp_path: Path) -> None:
        out = tmp_path / "result.json"
        result = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "scripts" / "eval_annotation.py"),
                str(FIXTURES / "eval_gold.csv"),
                str(FIXTURES / "eval_pred.tsv"),
                "--taxonomy", str(FIXTURES / "eval_taxonomy.json"),
                "--json", str(out),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stderr
        assert "中カテゴリ" in result.stdout
        data = json.loads(out.read_text(encoding="utf-8"))
        assert data["fields"]["小カテゴリ"]["accuracy"] == pytest.approx(1 / 3)

    def test_cli_reports_bad_input_without_traceback(self, tmp_path: Path) -> None:
        bad = tmp_path / "bad.csv"
        bad.write_text("panel_id,主語\np1,山田\n", encoding="utf-8")
        result = subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "eval_annotation.py"), str(bad), str(bad)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode != 0
        assert "Traceback" not in result.stderr
