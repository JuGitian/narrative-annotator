"""AI の記録と、分析者が直したシートの値を比べる（docs/EVALUATION.md「AI の記録」）。

LLM も API も呼ばない。シートの書き出し（CSV/TSV）と、Drive の `AIの記録/` から落とした
JSON を渡す。

使い方:
    python scripts/compare_ai_human.py panels_作品.csv ai_panels_*.json \\
        --corrections out/corrections.tsv

終了コード: 0 = 比べた、2 = 読めない。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.eval.ai_human import (  # noqa: E402
    compare_ai_human,
    corrections_tsv,
    format_report,
    latest_records,
    sheet_units,
)
from api.eval.annotation import read_table  # noqa: E402


def build_parser() -> argparse.ArgumentParser:
    """引数の定義を作る。"""
    parser = argparse.ArgumentParser(description="AI の記録と、分析者が直したシートの値を比べる")
    parser.add_argument("sheet", type=Path, help="panels_<作品> か paragraphs_<作品> の書き出し（CSV/TSV）")
    parser.add_argument("logs", type=Path, nargs="+", help="AI の記録（ai_panels_*.json / ai_paragraphs_*.json）")
    parser.add_argument("--corrections", type=Path, help="直された所の一覧を書く TSV")
    return parser


def main(argv: list[str] | None = None) -> int:
    """比べて結果を出す。

    Returns:
        終了コード（0 = 比べた、2 = 読めない）。
    """
    args = build_parser().parse_args(argv)
    try:
        logs = [json.loads(path.read_text(encoding="utf-8")) for path in args.logs]
        records = latest_records(logs)
        kind = logs[0].get("kind", "panels")
        units = sheet_units(read_table(args.sheet), kind)
    except (OSError, json.JSONDecodeError, ValueError) as error:
        print(f"読めません: {error}", file=sys.stderr)
        return 2

    result = compare_ai_human(records, units)
    print(format_report(result))
    if args.corrections:
        args.corrections.parent.mkdir(parents=True, exist_ok=True)
        args.corrections.write_text(corrections_tsv(result), encoding="utf-8")
        print(f"\n直された所の一覧: {args.corrections}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
