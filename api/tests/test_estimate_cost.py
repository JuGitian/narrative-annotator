"""費用の見込みを出す CLI（scripts/estimate_cost.py）のテスト。"""

import subprocess
import sys
from pathlib import Path

import pytest

from scripts.estimate_cost import estimate_plans, main

REPO_ROOT = Path(__file__).resolve().parents[2]
MILLION = 1_000_000


class TestEstimatePlans:
    def test_uses_the_published_prices(self) -> None:
        """入力・出力 100万トークンずつ、入力の半分がキャッシュ済みのとき。"""
        assert estimate_plans(MILLION, MILLION, hit_rate=0.5) == pytest.approx({
            "今のまま": 0.30 + 2.50,
            "暗黙のキャッシュ": 0.15 + 0.015 + 2.50,
            "Batch": 0.15 + 1.25,
            "両方": 0.075 + 0.0075 + 1.25,
        })

    def test_regional_prices(self) -> None:
        plans = estimate_plans(MILLION, MILLION, hit_rate=1.0, regional=True)
        assert plans["今のまま"] == pytest.approx(0.33 + 2.75)
        assert plans["暗黙のキャッシュ"] == pytest.approx(0.033 + 2.75)

    def test_no_hits_means_no_saving(self) -> None:
        plans = estimate_plans(1000, 100, hit_rate=0)
        assert plans["暗黙のキャッシュ"] == plans["今のまま"]
        assert plans["両方"] == plans["Batch"]


class TestCli:
    def test_default_is_the_measured_chapter(self) -> None:
        result = subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "estimate_cost.py")],
            capture_output=True, text=True, check=False,
        )
        assert result.returncode == 0, result.stderr
        assert "95,437" in result.stdout
        assert "8,471" in result.stdout
        assert "$0.0498" in result.stdout
        assert "ヒット率 50%（仮定" in result.stdout
        assert "https://cloud.google.com/vertex-ai/generative-ai/pricing" in result.stdout
        assert "2026-12-24" in result.stdout

    def test_multiplies_by_chapters_and_volumes(self, capsys) -> None:
        main([
            "--input-tokens", "1000000", "--output-tokens", "0",
            "--chapters", "2.5", "--volumes", "4",
        ])
        (line,) = [x for x in capsys.readouterr().out.splitlines() if "今のまま" in x]
        assert "$0.3000" in line  # 1話
        assert "$0.7500" in line  # 1巻
        assert "$3.0000" in line  # 4巻

    @pytest.mark.parametrize("args", [
        ["--hit-rate", "1.5"], ["--hit-rate", "nan"], ["--volumes", "0"],
        ["--chapters", "-1"], ["--input-tokens", "-1"],
    ])
    def test_rejects_impossible_values(self, args, capsys) -> None:
        with pytest.raises(SystemExit):
            main(args)
        assert args[0] in capsys.readouterr().err
