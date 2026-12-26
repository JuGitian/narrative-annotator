"""研究室の物語構造カテゴリ定義（data/taxonomy.json）から、公開・コミットに載せてはいけない語を出す。

4 字以上か、記号（括弧・中点・斜線）を含む語を 1 行に 1 つ出す。2〜3 字の語（「依頼」など）は
普通の言葉として使うので出さない。note と version は定義の語ではないので除く。

使い方: python3 scripts/lab_terms.py data/taxonomy.json
"""

import json
import re
import sys


def lab_terms(taxonomy: object) -> set[str]:
    """定義の中の、載せてはいけない語を返す。"""
    words: set[str] = set()

    def walk(value: object) -> None:
        if isinstance(value, dict):
            for key, child in value.items():
                if key not in ("note", "version"):
                    walk(child)
        elif isinstance(value, list):
            for child in value:
                walk(child)
        elif isinstance(value, str) and (len(value) >= 4 or re.search(r"[()（）・/]", value)):
            words.add(value)

    walk(taxonomy)
    return words


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as f:
        print("\n".join(sorted(lab_terms(json.load(f)))))
