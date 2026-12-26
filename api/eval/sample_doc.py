"""本文とシーンの分類を並べた、読むだけの見本（HTML）を作る。

保存済みの /annotate-text の結果（JSON）と、青空文庫の TXT から作る。AI は呼ばない。
出した HTML は、Google ドライブに上げると Google ドキュメントに変換して読める。

分類の名前は研究室の物語構造カテゴリ定義の語なので、出力は git の外（out/）に置き、
公開しない。冒頭に「外へ共有しない」と書く。

使い方:
    python -m api.eval.sample_doc --txt data/novel/melos/hashire_merosu.txt \\
        --result out/text-compare/melos/gemini-3.5-flash-lite.json \\
        --model gemini-3.5-flash-lite --analyzed-on 12/25 --out out/lab-sample/melos-sample.html
"""

import argparse
import html
from collections.abc import Mapping
from pathlib import Path

from api.novel.aozora import NovelDocument, decode_text, parse_aozora


class SampleMismatchError(ValueError):
    """本文の段落と、結果の段落が揃わない（別の版の本文・別の分け方の結果）。"""


def _check_coverage(paragraph_ids: list[str], rows_by_id: Mapping[str, Mapping]) -> None:
    missing = [pid for pid in paragraph_ids if pid not in rows_by_id]
    extra = [pid for pid in rows_by_id if pid not in set(paragraph_ids)]
    if missing:
        raise SampleMismatchError(
            f"結果に無い段落が {len(missing)} / {len(paragraph_ids)} あります（最初: {missing[0]}）。"
            "本文の版か、段落の分け方が違います"
        )
    if extra:
        raise SampleMismatchError(f"本文に無い段落の結果が {len(extra)} 件あります（最初: {extra[0]}）")


def build_sample_html(doc: NovelDocument, result: Mapping, *, model: str, analyzed_on: str) -> str:
    """本文の段落をシーンごとにまとめ、シーンの分類とあらすじなどを添えた HTML を返す。

    Args:
        doc: 青空文庫の TXT を parse_aozora で読んだもの。
        result: /annotate-text の結果（rows と characters を持つ）。
        model: 分析に使ったモデルの名前（見本に書くだけ）。
        analyzed_on: 分析した日（見本に書くだけ）。

    Raises:
        SampleMismatchError: 本文の段落と結果の段落が 1 対 1 に揃わないとき。
    """
    e = html.escape
    paras = [p for c in doc.chapters for p in c.paragraphs]
    rows_by_id = {r["paragraph_id"]: r for r in result["rows"]}
    _check_coverage([p.paragraph_id for p in paras], rows_by_id)

    # シーンは本文の順に並べる（番号順ではなく、最初に出た順）
    scenes: dict = {}
    for p in paras:
        scenes.setdefault(rows_by_id[p.paragraph_id]["scene"], []).append(p)

    title = f"見本: {doc.title}（{doc.author}）の本文とシーンの分類"
    out = [f'<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>{e(title)}</title></head><body>',
           f"<h1>{e(title)}</h1>",
           f"<p><b>読むだけの見本です。</b>NarrativeAnnotator が {e(analyzed_on)} に AI（{e(model)}）で"
           "分析した結果を、本文と並べました。見本を作るときに AI は呼んでいません。"
           "分類は AI が付けたままで、人はまだ直していません。</p>",
           "<p>分類の名前は研究室の物語構造カテゴリ定義の語です。<b>この文書を外へ共有しないでください。</b></p>",
           f"<p>シーンの数 {len(scenes)}・段落の数 {len(paras)}。登場人物の名簿（AI）: "
           f"{e('、'.join(result.get('characters') or [])) or '（なし）'}</p>",
           "<h2>目次</h2><ol>"]

    def label(row: Mapping) -> str:
        return f"{row.get('mid_category', '')} / {row.get('sub_category', '')}"

    for items in scenes.values():
        out.append(f"<li>{e(label(rows_by_id[items[0].paragraph_id]))}"
                   f"（段落 {items[0].number}〜{items[-1].number}）</li>")
    out.append("</ol>")

    for number, items in scenes.items():
        row = rows_by_id[items[0].paragraph_id]
        out.append(f"<h2>シーン {e(str(number))}　{e(label(row))}</h2>")
        # 表の見出しは太字にしない（Google ドキュメントへの変換で ** の記号が残る）
        out.append('<table border="1" cellpadding="4">')
        fields = [
            ("段落", f"{items[0].number}〜{items[-1].number}"),
            ("主語 → 目的語", f"{row.get('subject') or '（なし）'} → {row.get('object') or '（なし）'}"),
            ("あらすじ（AI）", row.get("summary", "")),
            ("この分類にした理由（AI）", row.get("reason", "")),
            ("確からしさ（AI）", row.get("confidence", "")),
            ("シーンの登場人物", row.get("scene_characters", "")),
            ("シーンの感情", row.get("scene_emotions", "")),
        ]
        out.extend(f"<tr><td>{e(k)}</td><td>{e(str(v))}</td></tr>" for k, v in fields)
        out.append("</table>")
        for p in items:
            speaker = rows_by_id[p.paragraph_id].get("speaker") or ""
            tag = f" <small>［話者: {e(speaker)}］</small>" if speaker else ""
            out.append(f"<p><small>{p.number}</small>　{e(p.text)}{tag}</p>")

    out += ["<h2>本文について</h2>",
            f"<p>本文は、青空文庫の「{e(doc.title)}」（{e(doc.author)}）のテキストファイルから取りました。</p>",
            "<p>この見本では、段落に分けて段落の番号を付け、ルビと注記を除き、AI の分析結果を挟みました。"
            "青空文庫のファイルそのものではありません。</p>",
            "<p>以下は、元のファイルの末尾の情報です（そのまま写しています）。</p>",
            f"<pre>{e(doc.colophon)}</pre>",
            "</body></html>"]
    return "\n".join(out)


def main() -> None:
    """コマンドラインから見本を作る。"""
    import json

    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--txt", required=True, type=Path)
    parser.add_argument("--result", required=True, type=Path)
    parser.add_argument("--model", required=True)
    parser.add_argument("--analyzed-on", required=True)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    doc = parse_aozora(decode_text(args.txt.read_bytes()))
    result = json.loads(args.result.read_text(encoding="utf-8"))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(build_sample_html(doc, result, model=args.model, analyzed_on=args.analyzed_on), encoding="utf-8")
    print(f"作りました: {args.out}")


if __name__ == "__main__":
    main()
