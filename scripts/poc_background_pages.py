"""ページの画像から背景史を付ける PoC（JUL-667）。

PDF の 1 話分のページを描画し、コマの枠と読み順の番号を焼き込んで、1 回の呼び出しで順番に見せる。
シーンの区切り・背景史の有無・4 要素・根拠のページとコマ・確信度を出させ、人が確かめる表（未確認）にする。

データ（PDF・コマの行・語彙・見本）はパスで受け取る。結果は --out のフォルダ（リポジトリの外）に書く。
既定では費用の見込みを出すだけで、--yes を付けたときだけ呼ぶ。見込みが --max-yen を超えたら呼ばない。

使い方:
    .venv/bin/python scripts/poc_background_pages.py 001bj.pdf --pages 4-61 --work 作品名 \\
        --panels panels.json --vocab vocab.json --examples examples.json --out 出力先 [--yes]

認証は Vertex AI の ADC（gcloud auth application-default login）。呼び先は環境変数 VERTEX_PROJECT。
"""

import argparse
import io
import json
import sys
import time
from pathlib import Path

from PIL import ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.background_pages import (  # noqa: E402
    PAGES_SYSTEM_PROMPT, REVIEW_HEADERS, build_pages_prompt, build_pages_schema, carry_over,
    estimate_pages_input_tokens, pages_from_panels, parse_pages_response, review_rows,
)
from api.annotator.vertex import create_client, estimate_cost_usd  # noqa: E402
from api.pdf_split import render_pdf_pages  # noqa: E402

YEN_PER_USD = 160
LONG_EDGE = 1400
DEFAULT_MODEL = "gemini-3.5-flash-lite"


def draw_panels(image, boxes: list[list[float]]) -> bytes:
    """ページ画像にコマの枠と読み順の番号を赤で焼き込み、PNG にする。"""
    image = image.convert("RGB")
    draw = ImageDraw.Draw(image)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", max(28, image.width // 26))
    except OSError:
        font = ImageFont.load_default()
    for number, (x, y, w, h) in enumerate(boxes, start=1):
        left, top = x * image.width, y * image.height
        draw.rectangle([left, top, (x + w) * image.width, (y + h) * image.height], outline="red", width=4)
        draw.text((left + 8, top + 6), str(number), fill="red", font=font)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def build_parser() -> argparse.ArgumentParser:
    """引数の定義を作る。"""
    parser = argparse.ArgumentParser(description="ページの画像から背景史を付ける PoC")
    parser.add_argument("pdf", type=Path, help="単行本の PDF（読むだけ）")
    parser.add_argument("--pages", required=True, help="ページの範囲（例: 4-61）")
    parser.add_argument("--work", required=True, help="作品名")
    parser.add_argument("--panels", type=Path, required=True, help="コマの行の JSON（見出しの名前をキー）")
    parser.add_argument("--vocab", type=Path, required=True, help="背景史の語彙の JSON")
    parser.add_argument("--examples", type=Path, help="見本の JSON（ほかの作品の人の分類）")
    parser.add_argument("--previous", type=Path, nargs="*", default=[],
                        help="前の話の carry.json（この道具が --out に書くもの）。古い話から順に")
    parser.add_argument("--episode", default="", help="この話の名前（carry.json に書く。例: 第 2 話）")
    parser.add_argument("--scenes", type=Path, help="シーンの区切りの JSON（{scene_no, start_page, end_page} の並び）")
    parser.add_argument("--out", type=Path, required=True, help="結果を書くフォルダ（リポジトリの外）")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--max-output-tokens", type=int, default=16000)
    parser.add_argument("--max-yen", type=float, required=True, help="見込みがこれを超えたら呼ばない")
    parser.add_argument("--yes", action="store_true", help="見込みを確かめたうえで呼ぶ")
    return parser


def main(argv: list[str] | None = None) -> int:
    """見込みを出し、--yes なら呼んで結果を書く。"""
    args = build_parser().parse_args(argv)
    first, last = (int(v) for v in args.pages.split("-"))
    vocab = json.loads(args.vocab.read_text(encoding="utf-8"))
    examples = json.loads(args.examples.read_text(encoding="utf-8")) if args.examples else []
    pages, panel_ids = pages_from_panels(json.loads(args.panels.read_text(encoding="utf-8")), first, last)
    given = json.loads(args.scenes.read_text(encoding="utf-8")) if args.scenes else None
    previous = [json.loads(path.read_text(encoding="utf-8")) for path in args.previous]
    prompt = build_pages_prompt(args.work, vocab, examples, pages, scenes=given, previous=previous)
    schema = build_pages_schema(vocab)

    input_tokens = estimate_pages_input_tokens(len(pages), PAGES_SYSTEM_PROMPT + prompt + json.dumps(schema))
    estimate_yen = estimate_cost_usd(args.model, input_tokens, args.max_output_tokens) * YEN_PER_USD
    print(f"ページ {len(pages)} 枚・コマ {sum(p['panels'] for p in pages)}・見本 {len(examples)}")
    print(f"見込み: 入力 約 {input_tokens:,} トークン・出力 最大 {args.max_output_tokens:,} → 最大 約 {estimate_yen:.1f} 円")
    if estimate_yen > args.max_yen:
        print(f"見込みが上限（{args.max_yen} 円）を超えるので呼びません。ページ数か出力の上限を減らしてください")
        return 1
    if not args.yes:
        print("見込みだけを出しました（呼ぶときは --yes）")
        return 0

    from google.genai import types

    images = [
        draw_panels(page.image, pages[i]["boxes"])
        for i, page in enumerate(render_pdf_pages(args.pdf.read_bytes(), page_range=(first, last),
                                                  target_long_edge=LONG_EDGE))
    ]
    if len(images) != len(pages):
        print(f"描画したページの数が合いません: {len(images)} / {len(pages)}", file=sys.stderr)
        return 2
    contents = [prompt]
    for page, png in zip(pages, images):
        contents += [f"── {page['page']} ページ", types.Part.from_bytes(data=png, mime_type="image/png")]
    client = create_client()
    started = time.time()
    response = client.models.generate_content(
        model=args.model, contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=PAGES_SYSTEM_PROMPT, response_mime_type="application/json",
            response_schema=schema, temperature=0.2, max_output_tokens=args.max_output_tokens,
        ),
    )
    meta = response.usage_metadata
    used_in = meta.prompt_token_count or 0
    used_out = (meta.candidates_token_count or 0) + (getattr(meta, "thoughts_token_count", 0) or 0)
    actual_yen = estimate_cost_usd(args.model, used_in, used_out) * YEN_PER_USD
    print(f"実績: 入力 {used_in:,}・出力（考えた分を含む）{used_out:,} → 約 {actual_yen:.1f} 円（{time.time() - started:.0f} 秒）")

    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "raw.json").write_text(response.text or "", encoding="utf-8")
    scenes = parse_pages_response(json.loads(response.text), vocab, pages, given=given)
    (args.out / "carry.json").write_text(
        json.dumps(carry_over(args.episode or f"{args.pages} ページ", scenes), ensure_ascii=False), encoding="utf-8")
    rows = review_rows(args.work, scenes, panel_ids)
    (args.out / "review.json").write_text(json.dumps({"headers": REVIEW_HEADERS, "rows": rows}, ensure_ascii=False),
                                          encoding="utf-8")
    (args.out / "usage.json").write_text(json.dumps(
        {"model": args.model, "input_tokens": used_in, "output_tokens": used_out, "yen": actual_yen,
         "estimate_yen": estimate_yen}, ensure_ascii=False), encoding="utf-8")
    found = sum(1 for s in scenes if s["has_background"])
    print(f"シーン {len(scenes)}・背景史の有り {found}・表の行 {len(rows)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
