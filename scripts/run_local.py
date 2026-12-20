"""ローカル PDF に対して検出パイプラインを実行し、目視確認用の成果物を出す。

Day 2 の受け入れ基準「ブラよろ10ページをローカル実行し、目視で検出結果を
確認」のためのスクリプト。Cloud Run を経由せず、api/ のモジュールを直接使う。

使い方:
    .venv/bin/python scripts/run_local.py data/black_jack_ni_yoroshiku_vol1.pdf \
        --pages 1-10 --out out/day2

出力:
    - {out}/page_NNN.png     … 検出枠と読み順番号を重ねたページ画像
    - {out}/result.json      … /detect と同じ形の JSON
    - 標準出力               … ページごとの コマ数 / 被覆率 の一覧
"""

import argparse
import json
import sys
from pathlib import Path

from PIL import ImageDraw, ImageFont

# リポジトリルートを import パスに足す（scripts/ から api/ を使うため）
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from api.detector import PanelDetector  # noqa: E402
from api.order import estimate_reading_order  # noqa: E402
from api.pdf_split import render_pdf_pages  # noqa: E402
from api.quality import page_coverage  # noqa: E402

# 被覆率がこの値を下回るページは検出漏れの可能性が高い（Day 6 と同じ閾値）
COVERAGE_WARNING_THRESHOLD = 0.70


def parse_page_range(text: str | None) -> tuple[int, int] | None:
    """"1-10" 形式の文字列を (1, 10) に変換する。

    Args:
        text: "開始-終了" または None。

    Returns:
        (開始, 終了) のタプル。text が None なら None。
    """
    if text is None:
        return None
    start_str, _, end_str = text.partition("-")
    return (int(start_str), int(end_str or start_str))


def annotate_page(page_image, panels, order: list[int]):
    """ページ画像に検出枠と読み順番号を描き込む。

    Args:
        page_image: pdf_split.PageImage。
        panels: DetectedPanel のリスト。
        order: estimate_reading_order の結果（読み順のインデックス列）。

    Returns:
        描き込み済みの PIL 画像。
    """
    image = page_image.image.convert("RGB")
    draw = ImageDraw.Draw(image)
    font_size = max(24, page_image.width // 40)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", font_size)
    except OSError:
        font = ImageFont.load_default()

    for position, index in enumerate(order, start=1):
        panel = panels[index]
        x, y, w, h = panel.bbox
        left = x * page_image.width
        top = y * page_image.height
        right = (x + w) * page_image.width
        bottom = (y + h) * page_image.height

        color = "red" if panel.conf < 0.6 else "lime"
        draw.rectangle([left, top, right, bottom], outline=color, width=4)
        label = f"{position} ({panel.conf:.2f})"
        draw.text((left + 8, top + 8), label, fill=color, font=font)
    return image


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pdf", type=Path, help="対象 PDF のパス")
    parser.add_argument("--pages", default=None, help='ページ範囲。例 "1-10"')
    parser.add_argument("--out", type=Path, default=Path("out/local"), help="出力先")
    parser.add_argument("--dpi", type=int, default=300)
    parser.add_argument(
        "--model", default="models/manga_panel_detector_fp32.pt", help="重み .pt のパス"
    )
    args = parser.parse_args()

    args.out.mkdir(parents=True, exist_ok=True)
    detector = PanelDetector(model_path=args.model)
    page_range = parse_page_range(args.pages)

    result_pages = []
    print(f"{'page':>5} {'panels':>7} {'coverage':>9}")
    for page_image in render_pdf_pages(
        args.pdf.read_bytes(), dpi=args.dpi, page_range=page_range
    ):
        panels = detector.detect(page_image.image)
        bboxes = [panel.bbox for panel in panels]
        order = estimate_reading_order(bboxes)
        coverage = round(page_coverage(bboxes), 4)

        annotated = annotate_page(page_image, panels, order)
        annotated.save(args.out / f"page_{page_image.page_number:03d}.png")

        warning = "  ← 検出漏れの可能性" if coverage < COVERAGE_WARNING_THRESHOLD else ""
        print(f"{page_image.page_number:>5} {len(panels):>7} {coverage:>9.2%}{warning}")

        result_pages.append(
            {
                "page": page_image.page_number,
                "width": page_image.width,
                "height": page_image.height,
                "coverage": coverage,
                "panels": [
                    {
                        "bbox": list(panels[i].bbox),
                        "conf": panels[i].conf,
                        "order": pos,
                    }
                    for pos, i in enumerate(order, start=1)
                ],
            }
        )

    result = {
        "model": "leoxs22/manga-panel-detector-yolo26n",
        "dataset": "Manga109-s",
        "pages": result_pages,
    }
    (args.out / "result.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2)
    )
    print(f"\n出力先: {args.out}/")


if __name__ == "__main__":
    main()
