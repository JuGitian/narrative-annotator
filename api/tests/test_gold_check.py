"""評価セット（正解）の事前検査（docs/EVALUATION.md「書き出したら先に検査する」）のテスト。

測る前に、正解の CSV に足りないものを一度に知らせる。分析者との往復を減らすため、
止まる誤り（error）と、測れるが気をつけたいこと（warning）を分けて返す。
架空の作品・カテゴリ体系のフィクスチャだけを使う。
"""

import subprocess
import sys
from pathlib import Path

import pytest

from api.annotator.taxonomy import Taxonomy
from api.eval.annotation import parse_table
from api.eval.gold_check import check_gold, format_check

FIXTURES = Path(__file__).parent / "fixtures"
REPO_ROOT = Path(__file__).resolve().parents[2]

HEADER = "panel_id,作品,巻数,タイトル,シーン,主語,中カテゴリ,小カテゴリ,目的語,確認済,deleted"


def rows(*lines: str, header: str = HEADER) -> list[dict[str, str]]:
    """CSV の行からテスト用の行（見出し → 値）を作る。"""
    return parse_table("\n".join([header, *lines]), delimiter=",")


def scene_rows(count: int, *, checked: str = "TRUE") -> list[str]:
    """正しく付けたシーンを count 個作る（1シーン1コマ）。"""
    return [
        f"p{i:03d},架空作品,1,第1話,{i},山田,到来,初出,,{checked},FALSE"
        for i in range(1, count + 1)
    ]


def codes(result) -> set[str]:
    return {issue.code for issue in result.issues}


def levels(result, code: str) -> set[str]:
    return {issue.level for issue in result.issues if issue.code == code}


@pytest.fixture()
def taxonomy() -> Taxonomy:
    return Taxonomy.load(FIXTURES / "eval_taxonomy.json")


class TestReady:
    def test_enough_clean_scenes_are_ready(self, taxonomy: Taxonomy) -> None:
        result = check_gold(rows(*scene_rows(30)), taxonomy=taxonomy)
        assert result.ready is True
        assert result.issues == []
        assert result.checked_rows == 30
        assert result.scenes == 30
        assert result.episodes == 1

    def test_counts_scenes_per_episode(self, taxonomy: Taxonomy) -> None:
        # シーン番号は話ごとに振り直す。第1話のシーン1と第2話のシーン1は別のシーン
        data = rows(
            "a1,架空作品,1,第1話,1,山田,到来,初出,,TRUE,FALSE",
            "a2,架空作品,1,第1話,1,山田,到来,初出,,TRUE,FALSE",
            "b1,架空作品,1,第2話,1,佐藤,離脱,分離,,TRUE,FALSE",
        )
        result = check_gold(data, taxonomy=taxonomy, min_scenes=1)
        assert result.scenes == 2
        assert result.episodes == 2
        assert result.ready is True


class TestBlockingErrors:
    def test_missing_columns_is_error(self) -> None:
        data = rows("p1,山田,TRUE", header="panel_id,主語,確認済")
        result = check_gold(data)
        assert result.ready is False
        assert levels(result, "missing_columns") == {"error"}
        message = next(i.message for i in result.issues if i.code == "missing_columns")
        assert "シーン" in message and "中カテゴリ" in message and "小カテゴリ" in message

    def test_no_checked_rows_is_error(self) -> None:
        result = check_gold(rows(*scene_rows(40, checked="FALSE")))
        assert result.ready is False
        assert levels(result, "no_checked_rows") == {"error"}
        assert result.checked_rows == 0

    def test_out_of_taxonomy_labels_are_errors_with_values(self, taxonomy: Taxonomy) -> None:
        data = rows(
            *scene_rows(30),
            "x1,架空作品,1,第1話,31,山田,出現,初出,,TRUE,FALSE",
            "x2,架空作品,1,第1話,32,山田,到来,登場,,TRUE,FALSE",
        )
        result = check_gold(data, taxonomy=taxonomy)
        assert result.ready is False
        assert levels(result, "out_of_taxonomy_mid") == {"error"}
        assert levels(result, "out_of_taxonomy_sub") == {"error"}
        text = format_check(result)
        # どの語を直せばよいか分かるよう、値そのものを出す
        assert "出現" in text and "登場" in text

    def test_invalid_parent_child_pair_is_error(self, taxonomy: Taxonomy) -> None:
        data = rows(*scene_rows(30), "x1,架空作品,1,第1話,31,山田,到来,口論,,TRUE,FALSE")
        result = check_gold(data, taxonomy=taxonomy)
        assert result.ready is False
        assert levels(result, "invalid_pair") == {"error"}
        assert "到来" in format_check(result) and "口論" in format_check(result)

    def test_unchecked_rows_are_not_validated(self, taxonomy: Taxonomy) -> None:
        # 確認済でない行は正解として使わないので、体系外でも止めない
        data = rows(*scene_rows(30), "x1,架空作品,1,第1話,31,山田,出現,初出,,FALSE,FALSE")
        assert check_gold(data, taxonomy=taxonomy).ready is True

    def test_deleted_rows_are_ignored(self, taxonomy: Taxonomy) -> None:
        data = rows(*scene_rows(30), "x1,架空作品,1,第1話,31,山田,出現,初出,,TRUE,TRUE")
        result = check_gold(data, taxonomy=taxonomy)
        assert result.ready is True
        assert result.checked_rows == 30


class TestWarnings:
    def test_too_few_scenes_is_warning(self, taxonomy: Taxonomy) -> None:
        result = check_gold(rows(*scene_rows(10)), taxonomy=taxonomy)
        assert levels(result, "too_few_scenes") == {"warning"}
        # 少なくても測ることはできる（κ が揺れるだけ）
        assert result.ready is True
        assert "10" in format_check(result) and "30" in format_check(result)

    def test_min_scenes_is_configurable(self, taxonomy: Taxonomy) -> None:
        result = check_gold(rows(*scene_rows(10)), taxonomy=taxonomy, min_scenes=5)
        assert "too_few_scenes" not in codes(result)

    def test_checked_row_without_scene_is_warning(self, taxonomy: Taxonomy) -> None:
        data = rows(*scene_rows(30), "x1,架空作品,1,第1話,,山田,到来,初出,,TRUE,FALSE")
        result = check_gold(data, taxonomy=taxonomy)
        assert levels(result, "missing_scene") == {"warning"}
        assert result.ready is True

    def test_scene_with_empty_field_is_warning(self, taxonomy: Taxonomy) -> None:
        data = rows(*scene_rows(30), "x1,架空作品,1,第1話,31,,到来,,,TRUE,FALSE")
        result = check_gold(data, taxonomy=taxonomy)
        assert levels(result, "empty_field") == {"warning"}
        text = format_check(result)
        assert "主語" in text and "小カテゴリ" in text

    def test_empty_object_is_not_warned(self, taxonomy: Taxonomy) -> None:
        # 目的語は「無し」が正当な答え。空でも知らせない
        result = check_gold(rows(*scene_rows(30)), taxonomy=taxonomy)
        assert "empty_field" not in codes(result)

    def test_inconsistent_values_within_scene_is_warning(self, taxonomy: Taxonomy) -> None:
        data = rows(
            *scene_rows(30),
            "y1,架空作品,1,第1話,31,山田,到来,初出,,TRUE,FALSE",
            "y2,架空作品,1,第1話,31,山田,到来,再来,,TRUE,FALSE",
        )
        result = check_gold(data, taxonomy=taxonomy)
        assert levels(result, "inconsistent_scene") == {"warning"}
        assert result.ready is True

    def test_duplicate_panel_id_is_warning(self, taxonomy: Taxonomy) -> None:
        data = rows(*scene_rows(30), "p001,架空作品,1,第1話,1,山田,到来,初出,,TRUE,FALSE")
        result = check_gold(data, taxonomy=taxonomy)
        assert levels(result, "duplicate_panel_id") == {"warning"}

    def test_missing_title_column_is_warning(self, taxonomy: Taxonomy) -> None:
        header = "panel_id,作品,巻数,シーン,主語,中カテゴリ,小カテゴリ,目的語,確認済,deleted"
        data = rows(
            *[f"p{i},架空作品,1,{i},山田,到来,初出,,TRUE,FALSE" for i in range(1, 31)],
            header=header,
        )
        result = check_gold(data, taxonomy=taxonomy)
        assert levels(result, "missing_title") == {"warning"}

    def test_without_taxonomy_suggests_passing_it(self) -> None:
        result = check_gold(rows(*scene_rows(30)))
        assert levels(result, "no_taxonomy") == {"warning"}


class TestFormat:
    def test_ready_message(self, taxonomy: Taxonomy) -> None:
        text = format_check(check_gold(rows(*scene_rows(30)), taxonomy=taxonomy))
        assert "測れます" in text
        assert "30" in text

    def test_not_ready_message(self) -> None:
        text = format_check(check_gold(rows(*scene_rows(3, checked="FALSE"))))
        assert "直してください" in text


class TestCli:
    def _run(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "check_gold.py"), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_fixture_exits_zero(self) -> None:
        result = self._run(
            str(FIXTURES / "eval_gold.csv"),
            "--taxonomy", str(FIXTURES / "eval_taxonomy.json"),
            "--min-scenes", "1",
        )
        assert result.returncode == 0, result.stderr
        assert "測れます" in result.stdout

    def test_not_ready_exits_one(self, tmp_path: Path) -> None:
        bad = tmp_path / "gold.csv"
        bad.write_text(HEADER + "\n" + "\n".join(scene_rows(3, checked="FALSE")) + "\n",
                       encoding="utf-8")
        result = self._run(str(bad))
        assert result.returncode == 1
        assert "Traceback" not in result.stderr

    def test_unreadable_input_exits_two(self, tmp_path: Path) -> None:
        result = self._run(str(tmp_path / "missing.csv"))
        assert result.returncode == 2
        assert "Traceback" not in result.stderr
