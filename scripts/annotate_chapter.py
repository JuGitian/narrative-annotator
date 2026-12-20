"""物語構造アノテーションを行う（Phase 2 タスク②）。

PDF のページを描画し、コマ枠と読み順を焼き込んだ画像を VLM に渡して、
シーン分割と物語構造アノテーションを行う。

シーン境界は現状シートに無いため、本スクリプトでは AI に提案させる
（docs/PHASE2_DESIGN.md §2.1 の「AI 提案 → 人手確定」の提案側）。

使い方:
    # 話番号で指定（先に scan_structure.py を実行しておく）
    .venv/bin/python scripts/annotate_chapter.py data/001bj.pdf --chapter 1

    # ページ範囲を直接指定
    .venv/bin/python scripts/annotate_chapter.py data/001bj.pdf --pages 4-61

    # 全ページ（--chapter も --pages も省略した場合）
    .venv/bin/python scripts/annotate_chapter.py data/001bj.pdf

    # モデルを切り替える
    .venv/bin/python scripts/annotate_chapter.py data/001bj.pdf --chapter 1 \\
        --model gemini-3.1-pro-preview

認証は Vertex AI の ADC を使う（入出力が製品改善に使われないため、
研究室のカテゴリ定義を送る用途に適する）:
    gcloud auth application-default login
"""

import argparse
import io
import json
import sys
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.annotator.repair import CategoryStatus, repair_scene_categories  # noqa: E402
from api.annotator.taxonomy import Taxonomy  # noqa: E402
from api.annotator.vertex import (  # noqa: E402
    add_model_arguments, create_client, estimate_cost_usd,
)
from api.detector import PanelDetector  # noqa: E402
from api.order import estimate_reading_order  # noqa: E402
from api.pdf_split import render_pdf_pages  # noqa: E402

# アノテーション用の画像解像度。コマ検出用（2400px）より落として費用を抑える
ANNOTATE_LONG_EDGE = 1400

# 1回の呼び出しに載せるページ数。多いほど文脈が効くが出力が長くなる
PAGES_PER_CALL = 4

SYSTEM_PROMPT = """\
あなたは物語構造分析の専門家です。日本の漫画を読み、研究室で定義された
カテゴリ体系に従ってシーン単位のアノテーションを行います。

【読み方】
- 日本の漫画なので、コマは右上から左下へ読みます
- 各ページのコマには読み順の番号が赤字で振ってあります

【シーンの単位】
- シーンとは、場所・時間・登場人物がおおむね一貫した一続きの出来事です
- 1シーンは通常2〜8コマです。1コマだけのシーンもあります
- シーン番号は話の先頭から通しで振ってください

【各シーンに付ける項目】
- subject: 動作主体。登場人物名。選択肢にない場合は「不明」
- mid_category / sub_category: カテゴリ体系から選ぶ。必ず親子関係が正しい組を選ぶ
- object: 動作客体。人物名。該当が無ければ空文字
- reason: なぜそのカテゴリを選んだか（80字以内）
- confidence: 判断の確信度 0〜1。迷ったら低くつけること

【重要】
- 確信が持てない場合に無理に当てはめないでください。confidence を下げて
  ください。後で人間が確認します
"""


def build_annotated_image(page_image, panels, order) -> bytes:
    """ページ画像にコマ枠と読み順番号を焼き込んで PNG にする。

    ページ全体の文脈を保ったままコマの範囲を示せるため、コマを1枚ずつ
    切り出すより精度が出る（docs/PHASE2_DESIGN.md §2.3）。

    Args:
        page_image: pdf_split.PageImage。
        panels: DetectedPanel のリスト。
        order: 読み順のインデックス列。

    Returns:
        PNG のバイト列。
    """
    image = page_image.image.convert("RGB")
    draw = ImageDraw.Draw(image)
    font_size = max(28, image.width // 26)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", font_size)
    except OSError:
        font = ImageFont.load_default()

    for position, index in enumerate(order, start=1):
        x, y, w, h = panels[index].bbox
        left, top = x * image.width, y * image.height
        draw.rectangle(
            [left, top, (x + w) * image.width, (y + h) * image.height],
            outline="red", width=4,
        )
        draw.text((left + 8, top + 6), str(position), fill="red", font=font)

    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def build_response_schema(taxonomy: Taxonomy, characters: list[str]) -> dict:
    """シーンの配列を返させるスキーマを作る。

    Args:
        taxonomy: カテゴリ体系。
        characters: 登場人物の名簿。

    Returns:
        構造化出力のスキーマ。
    """
    people = [*characters, "不明"]
    return {
        "type": "object",
        "properties": {
            "scenes": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "scene": {"type": "integer"},
                        # ページ番号そのものを書かせるとチャンク内の相対位置を
                        # 返すことがあるため、位置だけ答えさせて呼び出し側で
                        # 実ページ番号に対応づける
                        "page_indices": {
                            "type": "array", "items": {"type": "integer"},
                            "description": "今回渡した画像の何枚目か（1始まり）",
                        },
                        "panels": {"type": "string"},
                        "summary": {"type": "string"},
                        "subject": {"type": "string", "enum": people},
                        "mid_category": {
                            "type": "string", "enum": taxonomy.mid_categories
                        },
                        # 小カテゴリは enum にできない（Vertex の enum 上限は
                        # 225個で、体系は227個ある）。代わりに体系をプロンプト
                        # に全文載せ、受け取った値を検証・補正する。
                        # 小カテゴリ名は体系全体で一意なので、値さえ正しければ
                        # 親の中カテゴリは一意に定まる
                        "sub_category": {
                            "type": "string",
                            "description": "カテゴリ体系の小カテゴリ名を一字一句そのまま",
                        },
                        "object": {"type": "string"},
                        "reason": {"type": "string"},
                        "confidence": {"type": "number"},
                    },
                    "required": [
                        "scene", "page_indices", "summary", "subject",
                        "mid_category", "sub_category", "object",
                        "reason", "confidence",
                    ],
                },
            }
        },
        "required": ["scenes"],
    }


def taxonomy_text(taxonomy: Taxonomy) -> str:
    """カテゴリ体系をプロンプト用のテキストにする。

    Args:
        taxonomy: カテゴリ体系。

    Returns:
        「領域 / 中カテゴリ: 小カテゴリ…」の一覧。
    """
    lines = []
    for mid in taxonomy.mid_categories:
        lines.append(
            f"[{taxonomy.domain_of(mid)}] {mid}: " + " / ".join(taxonomy.subs_of(mid))
        )
    return "\n".join(lines)


def resolve_pages(indices, page_numbers: list[int]) -> list[int]:
    """チャンク内の画像位置（1始まり）を実ページ番号に直す。

    範囲外の値は捨てる。何も残らなければチャンク全体を対象とみなす。

    Args:
        indices: モデルが返した画像の位置。
        page_numbers: このチャンクの実ページ番号（画像と同じ順）。

    Returns:
        実ページ番号の一覧（昇順・重複なし）。
    """
    pages = {
        page_numbers[int(index) - 1]
        for index in indices
        if isinstance(index, (int, float)) and 1 <= int(index) <= len(page_numbers)
    }
    return sorted(pages) if pages else list(page_numbers)


def resolve_page_range(args) -> tuple[tuple[int, int] | None, str]:
    """対象ページ範囲を決める。

    優先順位は --chapter > --pages > 全ページ。--chapter は
    scan_structure.py が出した話構成から範囲を引く。

    Args:
        args: コマンドライン引数。

    Returns:
        (ページ範囲 or None, 対象の表示名)。

    Raises:
        SystemExit: 指定された話番号が話構成に無い場合。
    """
    if args.chapter is not None:
        structure = json.loads(args.structure.read_text(encoding="utf-8"))
        for chapter in structure["chapters"]:
            if chapter["number"] == args.chapter:
                return (
                    (chapter["start_page"], chapter["end_page"]),
                    chapter["title"],
                )
        raise SystemExit(
            f"第{args.chapter}話が {args.structure} にありません。"
            "先に scripts/scan_structure.py を実行してください"
        )

    if args.pages:
        start_str, _, end_str = args.pages.partition("-")
        return (int(start_str), int(end_str or start_str)), "指定ページ"

    return None, "全ページ"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path)
    parser.add_argument(
        "--pages", default=None,
        help='対象ページ。例 "4-61"。省略時は全ページ（--chapter 指定時はその話）',
    )
    parser.add_argument(
        "--chapter", type=int, default=None,
        help="scan_structure.py の結果から話番号で範囲を決める",
    )
    parser.add_argument(
        "--structure", type=Path, default=Path("out/structure/structure.json"),
        help="--chapter で参照する話構成ファイル",
    )
    parser.add_argument("--taxonomy", type=Path, default=Path("data/taxonomy.json"))
    parser.add_argument("--out", type=Path, default=Path("out/chapter"))
    add_model_arguments(parser)
    parser.add_argument(
        "--weights", default="models/manga_panel_detector_fp32.pt"
    )
    parser.add_argument(
        "--characters", default="",
        help="登場人物をカンマ区切りで指定（省略時は自動抽出）",
    )
    args = parser.parse_args()

    from google.genai import types

    args.out.mkdir(parents=True, exist_ok=True)
    taxonomy = Taxonomy.load(args.taxonomy)
    page_range, chapter_title = resolve_page_range(args)

    print(f"モデル: {args.model}")
    print(f"対象: {chapter_title}"
          f"（{'全ページ' if page_range is None else f'p{page_range[0]}〜{page_range[1]}'}）")
    print(f"カテゴリ体系: 中{len(taxonomy.mid_categories)} / "
          f"小{len(taxonomy.sub_categories)}（{taxonomy.version}）")

    # --- ページを描画してコマを検出し、注釈画像を作る ---
    detector = PanelDetector(model_path=args.weights)
    pages: list[tuple[int, bytes, int]] = []
    print("コマ検出中…")
    for page_image in render_pdf_pages(
        args.pdf.read_bytes(), page_range=page_range,
        target_long_edge=ANNOTATE_LONG_EDGE,
    ):
        panels = detector.detect(page_image.image)
        order = estimate_reading_order([panel.bbox for panel in panels])
        png = build_annotated_image(page_image, panels, order)
        pages.append((page_image.page_number, png, len(panels)))
        (args.out / f"page_{page_image.page_number:03d}.png").write_bytes(png)
    print(f"  {len(pages)}ページ / 計{sum(p[2] for p in pages)}コマ")

    client = create_client(args.project, args.location)

    # --- 登場人物の名簿（指定が無ければ冒頭ページから抽出） ---
    characters = [c.strip() for c in args.characters.split(",") if c.strip()]
    if not characters:
        print("登場人物を抽出中…")
        # 冒頭だけだと扉やカラーページで台詞が少なく取りこぼすため、
        # 話全体から均等に抜き出す
        step = max(len(pages) // 12, 1)
        sample = [types.Part.from_bytes(data=png, mime_type="image/png")
                  for _, png, _ in pages[::step][:12]]
        response = client.models.generate_content(
            model=args.model,
            contents=[*sample,
                      "この漫画に登場する人物をすべて列挙してください。"
                      "作中で呼ばれている名前（例: 斉藤）を使い、名前が"
                      "分からない人物は役割（例: 院長、老医師、看護師）で"
                      "表してください。主要人物だけでなく、台詞のある脇役も"
                      "含めてください。"],
            config=types.GenerateContentConfig(
                response_mime_type="application/json",
                response_schema={
                    "type": "object",
                    "properties": {
                        "characters": {"type": "array", "items": {"type": "string"}}
                    },
                    "required": ["characters"],
                },
            ),
        )
        characters = json.loads(response.text)["characters"]
    print(f"  登場人物: {', '.join(characters)}")

    # --- ページ群ごとにシーン分割 + アノテーション ---
    schema = build_response_schema(taxonomy, characters)
    all_scenes: list[dict] = []
    usage = {"input": 0, "output": 0}
    context = ""

    for start in range(0, len(pages), PAGES_PER_CALL):
        chunk = pages[start:start + PAGES_PER_CALL]
        page_numbers = [number for number, _, _ in chunk]
        print(f"アノテーション中… p{page_numbers[0]}〜p{page_numbers[-1]}")

        parts = [types.Part.from_bytes(data=png, mime_type="image/png")
                 for _, png, _ in chunk]
        instruction = (
            f"【カテゴリ体系】\n{taxonomy_text(taxonomy)}\n\n"
            f"【登場人物】\n{', '.join(characters)}\n\n"
            f"【直前までの流れ】\n{context or '（ここが話の冒頭です）'}\n\n"
            f"【今回の画像】{len(chunk)}枚（読む順に並んでいます）\n"
            f"page_indices には画像の何枚目かを1始まりで答えてください"
            f"（1〜{len(chunk)}）。\n"
            f"シーン番号は {len(all_scenes) + 1} から続けてください。"
        )

        for attempt in range(3):
            try:
                response = client.models.generate_content(
                    model=args.model,
                    contents=[*parts, instruction],
                    config=types.GenerateContentConfig(
                        system_instruction=SYSTEM_PROMPT,
                        response_mime_type="application/json",
                        response_schema=schema,
                        temperature=0.2,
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

        scenes = [
            repair_scene_categories(scene, taxonomy)
            for scene in json.loads(response.text)["scenes"]
        ]
        for scene in scenes:
            scene["pages"] = resolve_pages(scene.pop("page_indices", []), page_numbers)
        all_scenes.extend(scenes)

        context = "\n".join(
            f"S{s['scene']}: {s['summary']}（{s['mid_category']}/{s['sub_category']}）"
            for s in all_scenes[-3:]
        )

    # --- 出力 ---
    result = {
        "model": args.model,
        "taxonomy_version": taxonomy.version,
        "pages": "all" if page_range is None else f"{page_range[0]}-{page_range[1]}",
        "chapter": chapter_title,
        "characters": characters,
        "usage": usage,
        "scenes": all_scenes,
    }
    (args.out / "annotation.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2, default=str),
        encoding="utf-8",
    )

    header = ["シーン", "ページ", "コマ", "主語", "中カテゴリ",
              "小カテゴリ", "目的語", "確信度", "カテゴリ検証", "要約", "根拠"]
    lines = ["\t".join(header)]
    for s in all_scenes:
        lines.append("\t".join([
            str(s["scene"]),
            ",".join(f"p{p}" for p in s["pages"]),
            str(s.get("panels", "")),
            s["subject"], s["mid_category"],
            s["sub_category"], s["object"], f"{s['confidence']:.2f}",
            s["category_status"].value,
            s["summary"], s["reason"],
        ]))
    (args.out / "annotation.tsv").write_text("\n".join(lines), encoding="utf-8")

    status_count: dict[str, int] = {}
    for s in all_scenes:
        key = s["category_status"].value
        status_count[key] = status_count.get(key, 0) + 1
    low = sum(1 for s in all_scenes if s["confidence"] < 0.7)
    print(f"\nシーン数 {len(all_scenes)} / 低確信(<0.7) {low}")
    print("カテゴリ検証:", " / ".join(f"{k} {v}" for k, v in status_count.items()))
    cost = estimate_cost_usd(args.model, usage["input"], usage["output"])
    print(f"トークン: 入力 {usage['input']:,} / 出力 {usage['output']:,}"
          f"  概算 ${cost:.3f}")
    print(f"出力: {args.out}/annotation.tsv")


if __name__ == "__main__":
    main()
