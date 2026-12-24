"""小説の分析を、同じ入力で複数のモデルに掛けて比べる（JUL-605、docs/NOVEL_DESIGN.md §5）。

デプロイ済みの /annotate-text を、作品ごとのモデルの指定（model）を変えて呼ぶ。
結果はモデルごとに保存し、同じモデルの結果があれば呼び直さない（費用を二重にしない）。
有料の呼び出しをするので、実行の前に見積もりを JUL-307 に書くこと。

使い方:
    API_URL=... API_KEY=... python scripts/compare_text_models.py data/novel/melos/hashire_merosu.txt \\
        --taxonomy data/taxonomy.json --models gemini-3.5-flash-lite gemini-3.8-flash \\
        --reference gemini-3.5-flash --out out/text-compare/melos
"""

import argparse
import csv
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.text_llm import chunk_paragraphs  # noqa: E402
from api.eval.text_compare import (  # noqa: E402
    boundary_agreement, category_agreement, judge_rows, name_variants, status_counts,
)
from api.novel.ingest import document_to_dict  # noqa: E402
from api.novel.aozora import decode_text, parse_aozora  # noqa: E402

# 研究室の _emotions はシートにしか無いので、比較では基本感情の 8 語を使う
TRIAL_EMOTIONS = {
    "version": "trial-basic8",
    "emotions": [{"representative": word, "synonyms": []}
                 for word in ["喜び", "怒り", "悲しみ", "恐れ", "驚き", "嫌悪", "信頼", "期待"]],
}


def call_api(url: str, key: str, payload: dict) -> dict:
    """/annotate-text を呼ぶ。"""
    request = urllib.request.Request(
        url + "/annotate-text", data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Api-Key": key}, method="POST",
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        return json.loads(response.read().decode("utf-8"))


def annotate(doc: dict, model: str, taxonomy: dict, url: str, key: str) -> dict:
    """章ごとに約 6,000 字ずつ送り、段落の行と呼び出しの記録を返す。"""
    rows, calls, characters = [], [], []
    for chapter in doc["chapters"]:
        title = chapter["title"] or doc["title"]
        start_scene, context = 1, ""
        for chunk in chunk_paragraphs(chapter["paragraphs"]):
            payload = {
                "taxonomy": taxonomy, "emotions": TRIAL_EMOTIONS, "characters": characters,
                "context": context, "start_scene": start_scene, "model": model,
                "paragraphs": [{key_: p[key_] for key_ in
                                ("paragraph_id", "number", "text", "kind", "break_before")}
                               for p in chunk],
            }
            started = time.monotonic()
            result = call_api(url, key, payload)
            calls.append({"seconds": round(time.monotonic() - started, 1),
                          "paragraphs": len(chunk), "model": result["model"]})
            rows += [{**row, "_title": title} for row in result["paragraphs"]]
            start_scene, context = result["next_scene"], result["context"]
            characters += [name for name in result["characters"] if name not in characters]
    return {"rows": rows, "calls": calls, "characters": characters}


def main(argv: list[str] | None = None) -> int:
    """比較を実行する。終了コード 0: 成功、2: 入力の誤り。"""
    parser = argparse.ArgumentParser(description="小説の分析のモデル比較")
    parser.add_argument("txt", type=Path)
    parser.add_argument("--taxonomy", type=Path, required=True)
    parser.add_argument("--models", nargs="+", required=True)
    parser.add_argument("--reference", required=True, help="一致を測る基準のモデル（--models に含める）")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--offline", action="store_true", help="保存済みの結果だけで集計する（API を呼ばない）")
    args = parser.parse_args(argv)
    if args.reference not in args.models:
        print("エラー: --reference は --models に含めてください", file=sys.stderr)
        return 2

    doc = document_to_dict(parse_aozora(decode_text(args.txt.read_bytes())))
    taxonomy = json.loads(args.taxonomy.read_text(encoding="utf-8"))
    args.out.mkdir(parents=True, exist_ok=True)

    results = {}
    for model in args.models:
        path = args.out / f"{model}.json"
        if not path.exists():
            if args.offline:
                continue
            url, key = os.environ.get("API_URL", ""), os.environ.get("API_KEY", "")
            if not url or not key:
                print("エラー: API_URL と API_KEY を環境変数で渡してください", file=sys.stderr)
                return 2
            print(f"呼び出し: {model}")
            path.write_text(json.dumps(annotate(doc, model, taxonomy, url.rstrip("/"), key),
                                       ensure_ascii=False), encoding="utf-8")
        results[model] = json.loads(path.read_text(encoding="utf-8"))

    reference = results.get(args.reference, {}).get("rows", [])
    print("| モデル | シーン | 体系に無い | 直し | 表記の揺れ | 区切り F1 | 中の一致 | 中+小の一致 | 秒 |")
    print("|---|---|---|---|---|---|---|---|---|")
    for model, result in results.items():
        rows = result["rows"]
        counts = status_counts(rows)
        names = [row["subject"] for row in rows] + [
            name for row in rows for name in str(row.get("scene_characters", "")).split(",")]
        variants = name_variants(names)
        boundary = boundary_agreement(rows, reference) if model != args.reference else {"f1": "—"}
        category = category_agreement(rows, reference) if model != args.reference else {"mid": "—", "mid_sub": "—"}
        seconds = "/".join(str(call["seconds"]) for call in result["calls"])
        print(f"| {model} | {counts['scenes']} | {counts['invalid']} | {counts['repaired']} | "
              f"{len(variants)} | {boundary['f1']} | {category['mid']} | {category['mid_sub']} | {seconds} |")
        if variants:
            print(f"|   揺れ: {', '.join('/'.join(pair) for pair in variants)} |||||||||")

    texts = {p["paragraph_id"]: p["text"] for c in doc["chapters"] for p in c["paragraphs"]}
    judge = judge_rows({m: r["rows"] for m, r in results.items()}, texts)
    with (args.out / "judge.tsv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(judge[0]) if judge else ["モデル"], delimiter="\t")
        writer.writeheader()
        writer.writerows(judge)
    print(f"\n判定用の表: {args.out / 'judge.tsv'}（{len(judge)} 行。「当たり」に ○/× を人が付ける）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
