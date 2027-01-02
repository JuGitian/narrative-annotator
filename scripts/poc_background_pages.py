"""ページの画像から背景史を付ける PoC（JUL-667）。

PDF の 1 話分のページを描画し、コマの枠と読み順の番号を焼き込んで、1 回の呼び出しで順番に見せる。
シーンの区切り・背景史の有無・4 要素・根拠のページとコマ・確信度を出させ、人が確かめる表（未確認）にする。

データ（PDF・コマの行・語彙・見本）はパスで受け取る。結果は --out のフォルダ（リポジトリの外）に書く。
既定では費用の見込みを出すだけで、--yes を付けたときだけ呼ぶ。見込みが --max-yen を超えたら呼ばない。

使い方:
    .venv/bin/python scripts/poc_background_pages.py 001bj.pdf --pages 4-61 --work 作品名 \\
        --panels panels.json --vocab vocab.json --examples examples.json --out 出力先 [--yes]

モデル名が claude- で始まるときは Claude の API（無料クレジット）で呼ぶ。キーは --key-file から読み、
使った額は --ledger に記録して、この件の合計が --max-usd を超える呼び出しをしない。
小カテゴリが決まらなかったシーンは、そのページだけを見せて --minor-retries 回まで選び直させる。
それ以外のモデルは Vertex AI（ADC。呼び先は環境変数 VERTEX_PROJECT）。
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
    PAGES_SYSTEM_PROMPT, PROMPT_FIXED_TOKENS, REVIEW_HEADERS, build_content_retry_prompt, build_minor_retry_prompt, build_pages_prompt,
    build_pages_schema, carry_over, chunk_scenes, estimate_pages_input_tokens, merge_minor_retry, minor_undecided, unify_chains,
    chain_content_hints, content_missing, merge_content_retry,
    pages_from_panels, parse_pages_response, review_rows,
)
from api.annotator.background_pages_claude import (  # noqa: E402
    ClaudeLedger, build_claude_content, claude_cost_usd, claude_image_tokens, extract_json, read_api_key,
    schema_instruction, strict_schema,
)
from api.annotator.vertex import create_client, estimate_cost_usd  # noqa: E402
from api.pdf_split import render_pdf_pages  # noqa: E402

YEN_PER_USD = 160
LONG_EDGE = 1400
DEFAULT_MODEL = "gemini-3.5-flash-lite"


def draw_panels(image, boxes: list[list[float]], fmt: str = "PNG") -> bytes:
    """ページ画像にコマの枠と読み順の番号を赤で焼き込み、PNG（または JPEG）にする。"""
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
    image.save(buffer, format=fmt, **({"quality": 88} if fmt == "JPEG" else {}))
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
    parser.add_argument("--key-file", type=Path, help="Claude のキーのファイル（値は表示しない）")
    parser.add_argument("--ledger", type=Path, help="Claude で使った額の記録（リポジトリの外の JSON）")
    parser.add_argument("--max-usd", type=float, default=10.0, help="この件の Claude の合計の上限（ドル）")
    parser.add_argument("--effort", default="medium", choices=["low", "medium", "high"], help="Claude の effort")
    parser.add_argument("--chunk-pages", type=int, default=0,
                        help="Claude で 1 回に見せるページの上限（シーンの区切りでまとめる。0 なら分けない）")
    parser.add_argument("--no-format", action="store_true",
                        help="Claude の構造化出力を使わず、型は指示の文で示す（語彙はこちらの検査で確かめる）")
    parser.add_argument("--minor-retries", type=int, default=1, help="小が決まらないシーンを選び直させる回数の上限")
    parser.add_argument("--disclose-major", nargs="*", default=[],
                        help="背景史を明かす描写手法の大。これを選んだのに物語内容が空なら、1 回だけ選び直させる")
    return parser


def _claude_call(args, client, prompt: str, images: list[tuple[int, bytes]], schema: dict) -> tuple[str, int, int]:
    """Claude を 1 回呼ぶ。答えの JSON の文字列と、入力・出力（考えた分を含む）のトークン数を返す。"""
    output_config: dict = {"effort": args.effort}
    if args.no_format:
        prompt += schema_instruction(schema)
    else:
        output_config["format"] = {"type": "json_schema", "schema": strict_schema(schema)}
    with client.messages.stream(
        model=args.model, max_tokens=args.max_output_tokens, system=PAGES_SYSTEM_PROMPT,
        messages=[{"role": "user", "content": build_claude_content(prompt, images)}],
        output_config=output_config,
    ) as stream:
        message = stream.get_final_message()
    used_in = message.usage.input_tokens + (message.usage.cache_read_input_tokens or 0) \
        + (message.usage.cache_creation_input_tokens or 0)
    used_out = message.usage.output_tokens
    text = next((block.text for block in reversed(message.content) if block.type == "text"), "")
    if message.stop_reason != "end_turn":
        details = getattr(message, "stop_details", None)
        category = getattr(details, "category", None) if details is not None else None
        print(f"止まった理由: {message.stop_reason}" + (f"（{category}）" if category else ""), file=sys.stderr)
        return "", used_in, used_out
    if args.no_format:
        data = extract_json(text)
        if data is None:
            print("答えから JSON を読み取れませんでした", file=sys.stderr)
            return "", used_in, used_out
        return json.dumps(data, ensure_ascii=False), used_in, used_out
    return text, used_in, used_out


def _claude_estimate_usd(model: str, images: list[tuple[int, bytes]], sizes: list[tuple[int, int]], text: str,
                         max_output_tokens: int) -> tuple[int, float]:
    """Claude の見込み（入力のトークン数と、最大のドル）。文字はバイト数で多めに数える。"""
    input_tokens = sum(claude_image_tokens(w, h) for w, h in sizes) + len(text.encode("utf-8")) \
        + PROMPT_FIXED_TOKENS + 20 * len(images)
    return input_tokens, claude_cost_usd(model, input_tokens, max_output_tokens)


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

    if args.model.startswith("claude-"):
        return _main_claude(args, first, last, vocab, examples, pages, panel_ids, given, prompt, schema)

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
    scenes = parse_pages_response(json.loads(response.text), vocab, pages, given=given)
    _write_results(args, response.text or "", scenes, panel_ids,
                   {"model": args.model, "input_tokens": used_in, "output_tokens": used_out, "yen": actual_yen,
                    "estimate_yen": estimate_yen})
    return 0


def _write_results(args, raw: str, scenes: list[dict], panel_ids: dict, usage: dict) -> None:
    """--out に、答え・次の話への引き継ぎ・人が確かめる表・使った量を書く。"""
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "raw.json").write_text(raw, encoding="utf-8")
    (args.out / "carry.json").write_text(
        json.dumps(carry_over(args.episode or f"{args.pages} ページ", scenes), ensure_ascii=False), encoding="utf-8")
    rows = review_rows(args.work, scenes, panel_ids)
    (args.out / "review.json").write_text(json.dumps({"headers": REVIEW_HEADERS, "rows": rows}, ensure_ascii=False),
                                          encoding="utf-8")
    (args.out / "usage.json").write_text(json.dumps(usage, ensure_ascii=False), encoding="utf-8")
    found = sum(1 for s in scenes if s["has_background"])
    undecided = len(minor_undecided(scenes))
    print(f"シーン {len(scenes)}・背景史の有り {found}・小カテゴリ未決のシーン {undecided}・表の行 {len(rows)}")


def _main_claude(args, first, last, vocab, examples, pages, panel_ids, given, prompt, schema) -> int:
    """Claude で呼ぶ。まとまりごとに見込みと記録の上限を確かめ、小の未決は選び直させる。"""
    if args.key_file is None or args.ledger is None:
        print("Claude で呼ぶときは --key-file と --ledger が要ります", file=sys.stderr)
        return 2
    if args.chunk_pages and not given:
        print("--chunk-pages には --scenes（シーンの区切り）が要ります", file=sys.stderr)
        return 2
    ledger = ClaudeLedger(args.ledger, args.max_usd)
    rendered = list(render_pdf_pages(args.pdf.read_bytes(), page_range=(first, last), target_long_edge=LONG_EDGE))
    if len(rendered) != len(pages):
        print(f"描画したページの数が合いません: {len(rendered)} / {len(pages)}", file=sys.stderr)
        return 2
    images = [(pages[i]["page"], draw_panels(page.image, pages[i]["boxes"], fmt="JPEG"))
              for i, page in enumerate(rendered)]
    sizes = {pages[i]["page"]: page.image.size for i, page in enumerate(rendered)}
    previous = [json.loads(path.read_text(encoding="utf-8")) for path in args.previous]
    chunks = chunk_scenes(given, args.chunk_pages) if args.chunk_pages else [given]

    def part(chunk):
        if chunk is None:
            return pages, images
        wanted = {n for s in chunk for n in range(int(s["start_page"]), int(s["end_page"]) + 1)}
        return [p for p in pages if p["page"] in wanted], [im for im in images if im[0] in wanted]

    estimate_usd = 0.0
    for chunk in chunks:
        sub_pages, sub_images = part(chunk)
        text = PAGES_SYSTEM_PROMPT + build_pages_prompt(args.work, vocab, examples, sub_pages, scenes=chunk,
                                                        previous=previous) + json.dumps(schema, ensure_ascii=False)
        estimate_usd += _claude_estimate_usd(args.model, sub_images, [sizes[p] for p, _ in sub_images], text,
                                             args.max_output_tokens)[1]
    print(f"ページ {len(pages)} 枚・コマ {sum(p['panels'] for p in pages)}・見本 {len(examples)}・モデル {args.model}"
          f"・まとまり {len(chunks)}")
    print(f"見込み: 最大 約 ${estimate_usd:.2f}（約 {estimate_usd * YEN_PER_USD:.0f} 円）。"
          f"これまで ${ledger.spent_usd():.2f} / 上限 ${args.max_usd:.2f}")
    if estimate_usd * YEN_PER_USD > args.max_yen or not ledger.allows(estimate_usd):
        print("見込みが上限を超えるので呼びません")
        return 1
    if not args.yes:
        print("見込みだけを出しました（呼ぶときは --yes）")
        return 0

    import anthropic

    client = anthropic.Anthropic(api_key=read_api_key(args.key_file), max_retries=1)
    label = args.episode or args.pages
    started = time.time()
    total_usd, calls, raws, scenes = 0.0, 0, [], []
    for index, chunk in enumerate(chunks, start=1):
        sub_pages, sub_images = part(chunk)
        inner = [carry_over(f"{label} の前半", scenes)] if scenes else []
        chunk_prompt = build_pages_prompt(args.work, vocab, examples, sub_pages, scenes=chunk,
                                          previous=previous + inner)
        raw, used_in, used_out = _claude_call(args, client, chunk_prompt, sub_images, schema)
        usd = claude_cost_usd(args.model, used_in, used_out)
        ledger.add({"model": args.model, "what": f"{label} まとまり {index}", "input_tokens": used_in,
                    "output_tokens": used_out, "usd": usd})
        total_usd, calls = total_usd + usd, calls + 1
        print(f"まとまり {index}/{len(chunks)}: 入力 {used_in:,}・出力 {used_out:,} → ${usd:.3f}")
        if not raw:
            print("答えが型どおりに終わらなかったので、ここで止めます（結果は書きません）", file=sys.stderr)
            return 3
        raws.append(json.loads(raw))
        scenes += parse_pages_response(raws[-1], vocab, sub_pages, given=chunk)
    for _ in range(max(0, args.minor_retries)):
        undecided = minor_undecided(scenes)
        if not undecided:
            break
        sub_pages, sub_images = part(undecided)
        retry_prompt = build_minor_retry_prompt(args.work, vocab, sub_pages, undecided)
        _, retry_usd = _claude_estimate_usd(args.model, sub_images, [sizes[p] for p, _ in sub_images],
                                            PAGES_SYSTEM_PROMPT + retry_prompt + json.dumps(schema, ensure_ascii=False),
                                            args.max_output_tokens)
        if not ledger.allows(retry_usd):
            print("選び直しの見込みが上限を超えるので、選び直しません")
            break
        retry_raw, r_in, r_out = _claude_call(args, client, retry_prompt, sub_images, schema)
        r_usd = claude_cost_usd(args.model, r_in, r_out)
        ledger.add({"model": args.model, "what": f"{label} 小の選び直し", "input_tokens": r_in,
                    "output_tokens": r_out, "usd": r_usd})
        total_usd, calls = total_usd + r_usd, calls + 1
        print(f"選び直し（シーン {len(undecided)}）: ${r_usd:.3f}")
        if retry_raw:
            sub_given = [{k: s[k] for k in ("scene_no", "start_page", "end_page")} for s in undecided]
            scenes = merge_minor_retry(scenes, parse_pages_response(json.loads(retry_raw), vocab, sub_pages,
                                                                    given=sub_given))
    scenes, merged = unify_chains(scenes)
    for m in merged:
        print(f"連鎖をそろえた: {m['from']} → {m['to']}（シーン {m['scenes']}）")
    targets = content_missing(scenes, args.disclose_major)
    if targets:
        sub_pages, sub_images = part(targets)
        retry_prompt = build_content_retry_prompt(args.work, vocab, sub_pages, targets, chain_content_hints(scenes))
        _, retry_usd = _claude_estimate_usd(args.model, sub_images, [sizes[p] for p, _ in sub_images],
                                            PAGES_SYSTEM_PROMPT + retry_prompt + json.dumps(schema, ensure_ascii=False),
                                            args.max_output_tokens)
        retried: list[dict] = []
        if ledger.allows(retry_usd):
            retry_raw, r_in, r_out = _claude_call(args, client, retry_prompt, sub_images, schema)
            r_usd = claude_cost_usd(args.model, r_in, r_out)
            ledger.add({"model": args.model, "what": f"{label} 物語内容の選び直し", "input_tokens": r_in,
                        "output_tokens": r_out, "usd": r_usd})
            total_usd, calls = total_usd + r_usd, calls + 1
            print(f"物語内容の選び直し（連鎖 {len(targets)}）: ${r_usd:.3f}")
            if retry_raw:
                sub_given = list({t["scene_no"]: {k: t[k] for k in ("scene_no", "start_page", "end_page")}
                                  for t in targets}.values())
                retried = parse_pages_response(json.loads(retry_raw), vocab, sub_pages, given=sub_given)
        else:
            print("物語内容の選び直しの見込みが上限を超えるので、選び直さず未決にします")
        scenes = merge_content_retry(scenes, targets, retried)
    print(f"合計: {calls} 回・${total_usd:.3f}（約 {total_usd * YEN_PER_USD:.0f} 円・{time.time() - started:.0f} 秒）")
    _write_results(args, json.dumps(raws, ensure_ascii=False), scenes, panel_ids,
                   {"model": args.model, "effort": args.effort, "calls": calls, "usd": total_usd,
                    "yen": total_usd * YEN_PER_USD, "estimate_usd": estimate_usd})
    return 0


if __name__ == "__main__":
    sys.exit(main())
