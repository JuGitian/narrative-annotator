"""シーン分析（物語構造のアノテーション）の費用の見込みを出す。

API は呼ばない。トークン数と巻・話の数から「今のまま / 暗黙のキャッシュ /
Batch / 両方」の費用を計算して表で出す。

使い方:
    # 第1話の実績（1話分）
    python3 scripts/estimate_cost.py

    # 13巻分。第1話は58ページと長いので、1巻（209ページ）は約3.6話分と数える
    python3 scripts/estimate_cost.py --chapters 3.6 --volumes 13 --hit-rate 0.3
"""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.vertex import estimate_cost_usd  # noqa: E402

MODEL = "gemini-3.5-flash-lite"

# 入力・出力・キャッシュ済み入力の単価は api/annotator/vertex.py にある。
# ここの倍率も含めて、下のページで確認した
PRICE_SOURCE_URL = "https://cloud.google.com/vertex-ai/generative-ai/pricing"
PRICE_CHECKED_ON = "2026-12-24"
# Batch は入力（キャッシュ済みを含む）・出力とも半額
BATCH_RATE = 0.5
# Global 以外のリージョンは、どの単価も1割高い（入力 $0.33・出力 $2.75）
REGIONAL_RATE = 1.1

# 第1話（58ページ）の実績
MEASURED_INPUT_TOKENS = 95_437
MEASURED_OUTPUT_TOKENS = 8_471

# 実測が無いための仮の値
ASSUMED_HIT_RATE = 0.5


def estimate_plans(
    input_tokens: int, output_tokens: int, hit_rate: float, regional: bool = False
) -> dict[str, float]:
    """1話分の費用を、やり方ごとに計算する。

    Args:
        input_tokens: 入力トークン数。
        output_tokens: 出力トークン数。
        hit_rate: 入力のうちキャッシュから読まれる割合（0〜1）。
        regional: Global 以外のリージョンの単価で計算するか。

    Returns:
        やり方 → USD。
    """
    rate = REGIONAL_RATE if regional else 1.0
    cached_tokens = round(input_tokens * hit_rate)
    plain = estimate_cost_usd(MODEL, input_tokens, output_tokens) * rate
    cached = estimate_cost_usd(MODEL, input_tokens, output_tokens, cached_tokens) * rate
    return {
        "今のまま": plain,
        "暗黙のキャッシュ": cached,
        "Batch": plain * BATCH_RATE,
        "両方": cached * BATCH_RATE,
    }


def format_report(args: argparse.Namespace) -> str:
    """費用の表と、読むときの注意を文にする。"""
    plans = estimate_plans(
        args.input_tokens, args.output_tokens, args.hit_rate, args.regional
    )
    base = plans["今のまま"]
    region = "Global 以外" if args.regional else "Global"
    lines = [
        f"モデル: {MODEL}（{region}）",
        f"1話あたり: 入力 {args.input_tokens:,} / 出力 {args.output_tokens:,} トークン",
        f"数量: 1巻 {args.chapters:g} 話分 × {args.volumes} 巻",
        "",
        "| やり方 | 1話 | 1巻 | 全体 | 今との差 |",
        "|---|---|---|---|---|",
    ]
    for name, chapter in plans.items():
        volume = chapter * args.chapters
        change = (chapter / base - 1) * 100 if base else 0.0
        lines.append(
            f"| {name} | ${chapter:.4f} | ${volume:.4f} "
            f"| ${volume * args.volumes:.4f} | {change:+.0f}% |"
        )
    lines += [
        "",
        f"※ ヒット率 {args.hit_rate:.0%}（仮定。実測ではない）。"
        "入力のうちキャッシュから読まれる割合",
        "※ 共通の先頭が最小の 4,096 トークンに届かなければ、ヒット率は 0% になる",
        "※ 作品構造の読み取りと、失敗・やり直しの分は含まない",
        f"※ 単価の出典: {PRICE_SOURCE_URL}（{PRICE_CHECKED_ON} 確認）",
    ]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> None:
    """引数を読み、費用の表を出す。"""
    parser = argparse.ArgumentParser(description="シーン分析の費用の見込みを出す（API は呼ばない）")
    parser.add_argument("--input-tokens", type=int, default=MEASURED_INPUT_TOKENS,
                        help="1話あたりの入力トークン数（既定は第1話の実績）")
    parser.add_argument("--output-tokens", type=int, default=MEASURED_OUTPUT_TOKENS,
                        help="1話あたりの出力トークン数（既定は第1話の実績）")
    parser.add_argument("--chapters", type=float, default=1,
                        help="1巻が何話分か。小数も可（既定 1）")
    parser.add_argument("--volumes", type=int, default=1, help="巻の数（既定 1）")
    parser.add_argument("--hit-rate", type=float, default=ASSUMED_HIT_RATE,
                        help="キャッシュのヒット率の仮定。0〜1（既定 0.5）")
    parser.add_argument("--regional", action="store_true",
                        help="Global 以外のリージョンの単価で計算する")
    args = parser.parse_args(argv)

    if args.input_tokens < 0:
        parser.error("--input-tokens は 0 以上にしてください")
    if args.output_tokens < 0:
        parser.error("--output-tokens は 0 以上にしてください")
    if not args.chapters > 0:
        parser.error("--chapters は 0 より大きくしてください")
    if args.volumes < 1:
        parser.error("--volumes は 1 以上にしてください")
    if not 0 <= args.hit_rate <= 1:
        parser.error("--hit-rate は 0〜1 にしてください")
    print(format_report(args))


if __name__ == "__main__":
    main()
