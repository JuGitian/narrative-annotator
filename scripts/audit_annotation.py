"""AI の出力（annotate_chapter.py の annotation.json）の間違い方を、正解なしで数える。

LLM は呼ばない。--rerepair を付けると、今の補正（repair）を掛け直した場合の
数も出す（補正を直したときの効き目を、AI を呼び直さずに確かめるため）。

使い方:
    python scripts/audit_annotation.py out/ch1/annotation.json --taxonomy data/taxonomy.json
    python scripts/audit_annotation.py out/ch1/annotation.json --taxonomy data/taxonomy.json --rerepair
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.repair import repair_scene_categories  # noqa: E402
from api.annotator.taxonomy import Taxonomy  # noqa: E402
from api.eval.audit import audit_scenes, format_audit  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    """集計を実行する。終了コード 0: 成功、2: 入力の誤り。"""
    parser = argparse.ArgumentParser(description="AI の出力の間違い方を、正解なしで数える")
    parser.add_argument("annotation", type=Path, help="annotate_chapter.py の annotation.json")
    parser.add_argument("--taxonomy", type=Path, required=True, help="カテゴリ体系 JSON")
    parser.add_argument("--rerepair", action="store_true",
                        help="今の補正を掛け直した場合の数も出す")
    args = parser.parse_args(argv)
    try:
        taxonomy = Taxonomy.load(args.taxonomy)
        scenes = json.loads(args.annotation.read_text(encoding="utf-8"))["scenes"]
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"エラー: {error}", file=sys.stderr)
        return 2

    print("■ 記録された出力")
    print(format_audit(audit_scenes(scenes, taxonomy)))
    if args.rerepair:
        # 要確認のシーンはモデルの元の値を保っているので、補正を掛け直せる
        repaired = [repair_scene_categories(scene, taxonomy) for scene in scenes]
        print("\n■ 今の補正を掛け直した場合")
        print(format_audit(audit_scenes(repaired, taxonomy)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
