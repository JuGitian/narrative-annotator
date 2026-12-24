"""AI アノテーションを人手の正解と突き合わせ、一致度を表と JSON で出す。

LLM は呼ばない。スプレッドシートの `panels_<作品名>` を CSV/TSV で
書き出したものを2つ渡すだけで動く（docs/EVALUATION.md）。

使い方:
    python scripts/eval_annotation.py gold.csv pred.csv
    python scripts/eval_annotation.py gold.csv pred.tsv \\
        --taxonomy data/taxonomy.json --aliases data/aliases.json \\
        --unit scene --json out/eval.json
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.taxonomy import Taxonomy  # noqa: E402
from api.eval.annotation import (  # noqa: E402
    DEFAULT_FIELDS, UNITS, evaluate, format_report, read_gold_table, read_table,
)


def build_parser() -> argparse.ArgumentParser:
    """引数の定義を作る。"""
    parser = argparse.ArgumentParser(
        description="AI アノテーションと人手の正解の一致度（一致率・Cohen's κ）を計算する"
    )
    parser.add_argument("gold", type=Path, help="人手の正解（panels シートの CSV/TSV）")
    parser.add_argument("pred", type=Path, help="AI の出力（同じ見出しの CSV/TSV）")
    parser.add_argument(
        "--unit", choices=UNITS, default="scene",
        help="数える単位（既定: scene。シーン単位の項目はシーンを1件として数える）",
    )
    parser.add_argument(
        "--fields", default=",".join(DEFAULT_FIELDS),
        help=f"評価する項目をカンマ区切りで（既定: {','.join(DEFAULT_FIELDS)}）",
    )
    parser.add_argument("--taxonomy", type=Path, help="カテゴリ体系 JSON（体系外の値を検出する）")
    parser.add_argument("--aliases", type=Path, help="人物名の名寄せ JSON（{\"別名\": \"正式名\"}）")
    parser.add_argument(
        "--all-gold-rows", action="store_true",
        help="確認済 = TRUE でない正解行も使う（既定は確認済の行だけ）",
    )
    parser.add_argument("--json", dest="json_path", help="結果の JSON の書き出し先（- で標準出力）")
    return parser


def main(argv: list[str] | None = None) -> int:
    """評価を実行する。

    Returns:
        終了コード（0: 成功、2: 入力の誤り）。
    """
    args = build_parser().parse_args(argv)
    try:
        taxonomy = Taxonomy.load(args.taxonomy) if args.taxonomy else None
        aliases = (
            json.loads(args.aliases.read_text(encoding="utf-8")) if args.aliases else None
        )
        if aliases is not None and not isinstance(aliases, dict):
            raise ValueError("--aliases は {\"別名\": \"正式名\"} の形の JSON にしてください")
        report = evaluate(
            read_gold_table(args.gold),
            read_table(args.pred),
            unit=args.unit,
            fields=[name.strip() for name in args.fields.split(",") if name.strip()],
            taxonomy=taxonomy,
            require_checked=not args.all_gold_rows,
            aliases=aliases,
        )
    except (OSError, ValueError, KeyError) as error:
        # json.JSONDecodeError は ValueError の派生
        print(f"エラー: {error}", file=sys.stderr)
        return 2

    payload = json.dumps(report.to_dict(), ensure_ascii=False, indent=2)
    if args.json_path == "-":
        print(payload)
        return 0

    print(format_report(report))
    if args.json_path:
        out = Path(args.json_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(payload + "\n", encoding="utf-8")
        print(f"\nJSON を書き出しました: {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
