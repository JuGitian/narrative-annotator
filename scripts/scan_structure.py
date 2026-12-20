"""作品ファイルの全ページを走査し、話構成を表にまとめる（Phase 2 タスク①）。

各ページの種別（表紙 / 目次 / 扉 / 本編 / 奥付 …）と、扉ページに書かれた
話タイトルを VLM で読み取り、話ごとのページ範囲を組み立てる。目次ページ
から読んだ一覧と突き合わせて確信度を補正する
（docs/PHASE2_DESIGN.md §1）。

使い方:
    .venv/bin/python scripts/scan_structure.py data/001bj.pdf
    .venv/bin/python scripts/scan_structure.py data/001bj.pdf --pages 1-60

認証（ADC）:
    gcloud auth application-default login
"""

import argparse
import io
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.vertex import (  # noqa: E402
    add_model_arguments, create_client, estimate_cost_usd,
)
from api.pdf_split import render_pdf_pages  # noqa: E402
from api.structure import PageInfo, build_chapters, cross_check_with_toc  # noqa: E402

# タイトル文字はページの1/10以上あるため、この解像度で読める。
# コマ検出用の2400pxを流用すると費用が数倍になる
SCAN_LONG_EDGE = 1024

# 1回の呼び出しに載せるページ数
PAGES_PER_CALL = 10

PAGE_TYPES = ["表紙", "目次", "扉", "本編", "奥付", "広告", "その他"]

SYSTEM_PROMPT = """\
あなたは漫画単行本の構成を読み取る担当者です。渡されたページ画像を見て、
各ページの種別と、そのページに書かれた話タイトルを報告してください。

【ページ種別】
- 表紙: 単行本の表紙・裏表紙
- 目次: 収録話の一覧が載っているページ
- 扉: 各話の始まりを示すページ。話タイトルが大きく書かれている
- 本編: 物語のコマが並ぶ通常のページ
- 奥付: 著者名・発行者・発行日などの書誌情報
- 広告: 他作品の宣伝
- その他: 白紙など上記に当てはまらないもの

【話タイトル】
- 扉ページに書かれた話タイトルを、見たままの文字で書き写してください
  （例:「第1話 研修医の夜」）
- 扉ページ以外では空文字にしてください
- 目次ページの場合は、そこに並ぶ話タイトルを toc_titles に列挙してください

【重要】
- 判断に迷う場合は confidence を下げてください。後で人間が確認します
- 話タイトルを推測で補わないでください。読めた文字だけを書いてください
"""

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "pages": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "page": {"type": "integer"},
                    "page_type": {"type": "string", "enum": PAGE_TYPES},
                    "chapter_title": {"type": "string"},
                    "toc_titles": {"type": "array", "items": {"type": "string"}},
                    "confidence": {"type": "number"},
                },
                "required": ["page", "page_type", "chapter_title", "confidence"],
            },
        }
    },
    "required": ["pages"],
}


def render_scan_images(pdf_path: Path, page_range) -> list[tuple[int, bytes]]:
    """走査用にページを描画する。

    Args:
        pdf_path: PDF のパス。
        page_range: (開始, 終了) または None（全ページ）。

    Returns:
        (ページ番号, PNG バイト列) の一覧。
    """
    images = []
    for page_image in render_pdf_pages(
        pdf_path.read_bytes(), page_range=page_range, target_long_edge=SCAN_LONG_EDGE
    ):
        buffer = io.BytesIO()
        page_image.image.convert("RGB").save(buffer, format="PNG")
        images.append((page_image.page_number, buffer.getvalue()))
    return images


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument(
        "--pages", default=None,
        help='対象ページ。例 "1-60"。省略時は全ページを走査する',
    )
    parser.add_argument("--out", type=Path, default=Path("out/structure"))
    add_model_arguments(parser)
    args = parser.parse_args()

    from google.genai import types

    args.out.mkdir(parents=True, exist_ok=True)
    page_range = None
    if args.pages:
        start_str, _, end_str = args.pages.partition("-")
        page_range = (int(start_str), int(end_str or start_str))

    print(f"モデル: {args.model}")
    print("ページを描画中…")
    images = render_scan_images(args.pdf, page_range)
    print(f"  {len(images)}ページ")

    client = create_client(args.project, args.location)

    page_infos: list[PageInfo] = []
    toc_titles: list[str] = []
    usage = {"input": 0, "output": 0}

    for start in range(0, len(images), PAGES_PER_CALL):
        chunk = images[start:start + PAGES_PER_CALL]
        numbers = [number for number, _ in chunk]
        print(f"走査中… p{numbers[0]}〜p{numbers[-1]}")

        parts = [types.Part.from_bytes(data=png, mime_type="image/png")
                 for _, png in chunk]
        instruction = (
            "画像は次のページ番号の順に並んでいます: "
            + ", ".join(f"p{n}" for n in numbers)
            + "\n各ページについて報告してください。"
        )

        for attempt in range(3):
            try:
                response = client.models.generate_content(
                    model=args.model,
                    contents=[*parts, instruction],
                    config=types.GenerateContentConfig(
                        system_instruction=SYSTEM_PROMPT,
                        response_mime_type="application/json",
                        response_schema=RESPONSE_SCHEMA,
                        temperature=0.0,
                    ),
                )
                break
            except Exception as error:  # noqa: BLE001
                if attempt == 2:
                    raise
                print(f"  失敗（{type(error).__name__}）。再試行します")
                time.sleep(5 * (attempt + 1))

        usage["input"] += response.usage_metadata.prompt_token_count or 0
        usage["output"] += response.usage_metadata.candidates_token_count or 0

        for entry in json.loads(response.text)["pages"]:
            page_infos.append(PageInfo(
                page=entry["page"],
                page_type=entry["page_type"],
                chapter_title=entry.get("chapter_title", ""),
                confidence=entry.get("confidence", 0.0),
            ))
            toc_titles.extend(entry.get("toc_titles") or [])

    chapters = cross_check_with_toc(build_chapters(page_infos), toc_titles)

    # --- 出力 ---
    result = {
        "model": args.model,
        "pdf": str(args.pdf),
        "toc_titles": toc_titles,
        "usage": usage,
        "pages": [
            {"page": p.page, "page_type": p.page_type,
             "chapter_title": p.chapter_title, "confidence": p.confidence}
            for p in page_infos
        ],
        "chapters": [
            {"number": c.number, "title": c.title, "start_page": c.start_page,
             "end_page": c.end_page, "page_count": c.page_count,
             "confidence": c.confidence, "toc_matched": c.toc_matched,
             "count_matches_toc": c.count_matches_toc}
            for c in chapters
        ],
    }
    (args.out / "structure.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    lines = ["\t".join(["話番号", "話タイトル", "開始ページ", "終了ページ",
                        "ページ数", "確信度", "目次一致", "確認済"])]
    for c in chapters:
        lines.append("\t".join([
            str(c.number), c.title, str(c.start_page), str(c.end_page),
            str(c.page_count), f"{c.confidence:.2f}",
            {True: "一致", False: "不一致", None: "-"}[c.toc_matched], "FALSE",
        ]))
    (args.out / "chapters.tsv").write_text("\n".join(lines), encoding="utf-8")

    cost = estimate_cost_usd(args.model, usage["input"], usage["output"])
    print(f"\n--- 話構成（{len(chapters)}話） ---")
    for c in chapters:
        mark = {True: "○", False: "×", None: "-"}[c.toc_matched]
        print(f"  第{c.number}話 p{c.start_page}〜{c.end_page} "
              f"({c.page_count}p) 目次{mark} conf{c.confidence:.2f}  {c.title}")
    if chapters and chapters[0].count_matches_toc is False:
        print(f"  ※ 目次の話数({len(toc_titles)})と検出数({len(chapters)})が不一致。"
              "取りこぼしの可能性あり")
    types_count: dict[str, int] = {}
    for p in page_infos:
        types_count[p.page_type] = types_count.get(p.page_type, 0) + 1
    print("ページ種別:", " / ".join(f"{k} {v}" for k, v in sorted(types_count.items())))
    print(f"トークン: 入力 {usage['input']:,} / 出力 {usage['output']:,}"
          f"  概算 ${cost:.3f}")
    print(f"出力: {args.out}/chapters.tsv")


if __name__ == "__main__":
    main()
