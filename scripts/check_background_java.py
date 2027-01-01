"""背景史の書き出し（BHG の JSON）から系列を作り、Java の入力と照合する（JUL-650）。

データはパスで受け取る。出力は件数と連鎖 ID だけで、カテゴリの語は出さない（研究室の資産のため）。

使い方:
    python scripts/check_background_java.py java入力.txt 書き出し1.json [書き出し2.json ...] [--min 132]

終了コード: 0 = 目安以上に一致、1 = 目安に届かない、2 = 読めない。
"""

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.eval.background_java import export_series, java_series, match_series  # noqa: E402


def build_parser() -> argparse.ArgumentParser:
    """引数の定義を作る。"""
    parser = argparse.ArgumentParser(description="背景史の書き出しと Java の入力（系列）を照合する")
    parser.add_argument("java", type=Path, help="Java の入力（1 行 1 連鎖、タブで区切ったシーン）")
    parser.add_argument("exports", type=Path, nargs="+", help="書き出しの JSON（1 作品 1 ファイル）")
    parser.add_argument("--min", type=int, default=132, help="一致してほしい行の数（既定: 132）")
    return parser


def main(argv: list[str] | None = None) -> int:
    """照合して結果を出す。"""
    args = build_parser().parse_args(argv)
    try:
        java = java_series(args.java.read_text(encoding="utf-8"))
        series = []
        for path in args.exports:
            series.extend(export_series(json.loads(path.read_text(encoding="utf-8"))))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, KeyError, ValueError) as error:
        print(f"読めません: {error}", file=sys.stderr)
        return 2
    result = match_series(java, series)
    print(f"一致: {result.matched} / {result.java_total} 行（書き出しの系列 {len(series)}）")
    by_work = Counter(item.work for item in result.unmatched_series)
    for work, count in by_work.items():
        print(f"  一致しない系列: {work} {count}")
    for item in result.unmatched_series:
        print(f"    {item.work} 連鎖 {item.chain}（シーン {len(item.scenes)}・空のシーンも含め {len(item.full)}）")
    print(f"  どの系列とも一致しない Java の行: {len(result.unmatched_java)}")
    return 0 if result.matched >= args.min else 1


if __name__ == "__main__":
    sys.exit(main())
