"""物語構造カテゴリ体系と、構造化出力スキーマの生成。

カテゴリ定義そのものは研究室の独自資産のためリポジトリに含めない
（`data/taxonomy.json` に置く。`data/` は gitignore 済み）。
本モジュールは体系の「形」だけを扱う。

自由生成させると「葛藤」「内的葛藤」「葛藤・迷い」のような表記ゆれが
必ず出てピボット集計が壊れるため、カテゴリは JSON Schema の enum で
閉じる（docs/PHASE2_DESIGN.md §2.2 ①）。
"""

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

# 名簿に無い人物が出たときの逃げ道。これが無いと存在しない人物を
# 無理に当てはめてしまう
UNKNOWN_CHARACTER = "不明"


@dataclass(frozen=True)
class Category:
    """1つの中カテゴリとその小カテゴリ群。

    Attributes:
        domain: 領域（「領域甲」など）。中カテゴリの上位のまとまり。
        mid: 中カテゴリ。
        subs: 小カテゴリの一覧。
    """

    domain: str
    mid: str
    subs: tuple[str, ...]


class Taxonomy:
    """物語構造カテゴリの体系。"""

    def __init__(
        self,
        version: str,
        categories: Sequence[Category],
        notes: Mapping[str, str] | None = None,
    ) -> None:
        """体系を構築する。

        Args:
            version: 体系の版（注釈に記録し、再現性を保つ）。
            categories: 中カテゴリの一覧。
            notes: カテゴリ名（中・小）→ 分析者の判断の目安。AI に渡す。
                体系に無い名前と空の目安は捨てる。

        Raises:
            ValueError: カテゴリが空、または小カテゴリが重複する場合。
        """
        if not categories:
            raise ValueError("カテゴリが空です")

        self.version = version
        self._categories = tuple(categories)

        # 小カテゴリ → 中カテゴリ の逆引き。重複があると親を一意に決められない
        self._parent: dict[str, str] = {}
        for category in self._categories:
            for sub in category.subs:
                if sub in self._parent:
                    raise ValueError(
                        f"小カテゴリが重複しています: {sub!r}"
                        f"（{self._parent[sub]} と {category.mid}）"
                    )
                self._parent[sub] = category.mid

        self._by_mid = {category.mid: category for category in self._categories}

        known = set(self._by_mid) | set(self._parent)
        self.notes: dict[str, str] = {
            name: text.strip()
            for name, text in (notes or {}).items()
            if name in known and isinstance(text, str) and text.strip()
        }

    @classmethod
    def from_dict(cls, data: dict) -> "Taxonomy":
        """辞書から体系を作る。

        Args:
            data: `{"version": str, "categories": [{"domain", "mid", "subs", "note"?}],
                "notes"?: {カテゴリ名: 判断の目安}}`。

        Returns:
            構築した Taxonomy。
        """
        categories = [
            Category(
                domain=entry["domain"], mid=entry["mid"], subs=tuple(entry["subs"])
            )
            for entry in data.get("categories", [])
        ]
        # 判断の目安は、中カテゴリの項目の note と、全体の notes の両方から集める
        notes = {
            entry["mid"]: entry["note"]
            for entry in data.get("categories", [])
            if entry.get("note")
        }
        notes.update(data.get("notes") or {})
        return cls(
            version=data.get("version", "unknown"), categories=categories, notes=notes
        )

    @classmethod
    def load(cls, path: Path | str) -> "Taxonomy":
        """JSON ファイルから体系を読む。

        Args:
            path: `data/taxonomy.json` などのパス。

        Returns:
            構築した Taxonomy。
        """
        return cls.from_dict(json.loads(Path(path).read_text(encoding="utf-8")))

    @property
    def mid_categories(self) -> list[str]:
        """中カテゴリの一覧（定義順）。"""
        return [category.mid for category in self._categories]

    @property
    def sub_categories(self) -> list[str]:
        """小カテゴリの一覧（定義順）。"""
        return [sub for category in self._categories for sub in category.subs]

    def subs_of(self, mid: str) -> list[str]:
        """中カテゴリに属する小カテゴリを返す。

        Args:
            mid: 中カテゴリ名。

        Returns:
            小カテゴリの一覧。未知の中カテゴリなら空。
        """
        category = self._by_mid.get(mid)
        return list(category.subs) if category else []

    def mid_of(self, sub: str) -> str | None:
        """小カテゴリの親（中カテゴリ）を返す。

        Args:
            sub: 小カテゴリ名。

        Returns:
            中カテゴリ名。未知の小カテゴリなら None。
        """
        return self._parent.get(sub)

    def domain_of(self, mid: str) -> str | None:
        """中カテゴリの領域を返す。

        Args:
            mid: 中カテゴリ名。

        Returns:
            領域名。未知なら None。
        """
        category = self._by_mid.get(mid)
        return category.domain if category else None

    def is_valid_pair(self, mid: str, sub: str) -> bool:
        """中カテゴリと小カテゴリの親子関係が正しいか判定する。

        小カテゴリ自体は実在しても親が違えば集計が壊れるため、
        モデルの出力は必ずこれで検証する。

        Args:
            mid: 中カテゴリ名。
            sub: 小カテゴリ名。

        Returns:
            正しい組み合わせなら True。
        """
        return self._parent.get(sub) == mid


def build_annotation_schema(
    taxonomy: Taxonomy, characters: Sequence[str]
) -> dict:
    """アノテーション結果の JSON Schema を作る。

    中／小カテゴリと登場人物を enum で閉じ、表記ゆれと存在しない値を
    構造的に防ぐ。

    Args:
        taxonomy: カテゴリ体系。
        characters: 登場人物の名簿。空でも良い。

    Returns:
        構造化出力に渡す JSON Schema。
    """
    people = [*characters, UNKNOWN_CHARACTER]

    return {
        "type": "object",
        "properties": {
            "scene": {"type": "string"},
            "subject": {"type": "string", "enum": people},
            "mid_category": {"type": "string", "enum": taxonomy.mid_categories},
            "sub_category": {"type": "string", "enum": taxonomy.sub_categories},
            # 目的語が無いシーンがあるため空を許す
            "object": {"type": "string", "enum": [*people, ""]},
            "reason": {"type": "string"},
            "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
        },
        "required": [
            "scene", "subject", "mid_category", "sub_category",
            "object", "reason", "confidence",
        ],
    }
