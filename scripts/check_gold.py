"""評価セット（人手の正解）を、測る前に検査する。

正解の CSV だけを読む。LLM は呼ばない（docs/EVALUATION.md）。

使い方:
    python scripts/check_gold.py gold.csv --taxonomy data/taxonomy.json

終了コード: 0 = 測れる、1 = 直すところがある、2 = 読めない。
"""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.taxonomy import Taxonomy  # noqa: E402
from api.eval.annotation import read_gold_table  # noqa: E402
from api.eval.gold_check import DEFAULT_MIN_SCENES, check_gold, format_check  # noqa: E402


def build_parser() -> argparse.ArgumentParser:
    """引数の定義を作る。"""
    parser = argparse.ArgumentParser(description="評価セット（人手の正解）を測る前に検査する")
    parser.add_argument("gold", type=Path, help="人手の正解（panels シートの CSV/TSV）")
    parser.add_argument("--taxonomy", type=Path, help="カテゴリ体系 JSON（体系外の語を調べる）")
    parser.add_argument(
        "--min-scenes", type=int, default=DEFAULT_MIN_SCENES,
        help=f"目安のシーン数（既定: {DEFAULT_MIN_SCENES}）",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    """検査を実行する。"""
    args = build_parser().parse_args(argv)
    try:
        taxonomy = Taxonomy.load(args.taxonomy) if args.taxonomy else None
        result = check_gold(read_gold_table(args.gold), taxonomy=taxonomy, min_scenes=args.min_scenes)
    except (OSError, ValueError, KeyError) as error:
        print(f"エラー: {error}", file=sys.stderr)
        return 2
    print(format_check(result))
    return 0 if result.ready else 1


if __name__ == "__main__":
    sys.exit(main())
