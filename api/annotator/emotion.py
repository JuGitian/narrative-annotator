"""感情の語彙解決と、シートに書く書式の組み立て。

シートには『主体:感情:客体』の形で書く。主体・客体が複数で感情が同じなら
「&」で結び、複数の感情は「,」で区切る。客体が無ければ末尾のコロンは付けない。

    斉藤&院長:気配り:患者1&患者2,斉藤:不信:院長

この書式を AI に直接生成させると区切り文字が揺れる（`:` と `：`、`&` の前後の
空白、全角の読点）。構造（主体の配列・感情語・客体の配列）で受け取り、整形は
ここで行う。感情語は代表語彙へ寄せ、体系に無い語は捨てる。

感情の代表語彙は73語で、Vertex AI の構造化出力の選択肢上限（225）に収まる。
小カテゴリ（227語）と違い選択肢を閉じられるので、体系外の語は本来出てこない。
ここでの寄せ直しは、選択肢を使わない経路（自由記述に落とした場合）への保険。
"""

from collections.abc import Sequence
from dataclasses import dataclass

from api.annotator.people import normalize_person

# 書式の区切り
SUBJECT_SEPARATOR = "&"
FIELD_SEPARATOR = ":"
ENTRY_SEPARATOR = ","


@dataclass(frozen=True)
class EmotionTaxonomy:
    """感情の代表語彙と類義語彙。

    Attributes:
        version: 体系の版（キャッシュの判定に使う）。
        representatives: 代表語彙（入力順）。
        by_word: 類義語彙・代表語彙 → 代表語彙 の対応。
    """

    version: str
    representatives: list[str]
    by_word: dict[str, str]

    @classmethod
    def from_dict(cls, payload: dict) -> "EmotionTaxonomy":
        """シートから渡された辞書を体系に変換する。

        Args:
            payload: `{"version", "emotions": [{"representative", "synonyms"}]}`。

        Returns:
            EmotionTaxonomy。
        """
        representatives: list[str] = []
        by_word: dict[str, str] = {}

        for entry in payload.get("emotions") or []:
            representative = str(entry.get("representative") or "").strip()
            if not representative:
                continue
            if representative not in by_word:
                representatives.append(representative)
            # 代表語彙自身も引けるようにする（類義語彙に含まれない体系もある）
            by_word.setdefault(representative, representative)
            for synonym in entry.get("synonyms") or []:
                word = str(synonym).strip()
                if word:
                    by_word.setdefault(word, representative)

        return cls(
            version=str(payload.get("version") or ""),
            representatives=representatives,
            by_word=by_word,
        )

    def resolve(self, word: str) -> str | None:
        """語を代表語彙に解決する。

        Args:
            word: 感情語。代表語彙でも類義語彙でもよい。

        Returns:
            代表語彙。体系に無ければ None。
        """
        return self.by_word.get(str(word or "").strip())


def _unique_names(names: Sequence[str] | None) -> list[str]:
    """空を除き、重複を出現順で1つにまとめる。"""
    seen: set[str] = set()
    result: list[str] = []
    for name in names or ():
        text = str(name or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        result.append(text)
    return result


def format_emotion(
    subjects: Sequence[str] | None, emotion: str, objects: Sequence[str] | None
) -> str:
    """感情1件を『主体:感情:客体』の形にする。

    Args:
        subjects: 主体の一覧。複数なら「&」で結ぶ。
        emotion: 感情語（代表語彙）。
        objects: 客体の一覧。空なら末尾のコロンを付けない。

    Returns:
        整形した文字列。主体または感情が無ければ空文字。
    """
    subject_names = _unique_names(subjects)
    word = str(emotion or "").strip()
    if not subject_names or not word:
        return ""

    parts = [SUBJECT_SEPARATOR.join(subject_names), word]
    object_names = _unique_names(objects)
    if object_names:
        parts.append(SUBJECT_SEPARATOR.join(object_names))
    return FIELD_SEPARATOR.join(parts)


def format_emotions(entries: Sequence[dict] | None) -> str:
    """感情の一覧を1つのセルに収まる文字列にする。

    Args:
        entries: `{"subjects", "emotion", "objects"}` の列。

    Returns:
        「,」で連結した文字列。書けるものが無ければ空文字。
    """
    texts: list[str] = []
    for entry in entries or ():
        text = format_emotion(
            entry.get("subjects"), entry.get("emotion", ""), entry.get("objects")
        )
        if text and text not in texts:
            texts.append(text)
    return ENTRY_SEPARATOR.join(texts)


def repair_emotions(
    entries: Sequence[dict] | None,
    taxonomy: EmotionTaxonomy,
    characters: Sequence[str] | None,
) -> str:
    """感情語と人物名を寄せてから整形する。

    感情語は代表語彙に解決し、解決できないものは捨てる（勝手な語を残すと
    集計できない）。人物名は名簿の表記へ寄せる。

    Args:
        entries: AI が返した感情の列。
        taxonomy: 感情の体系。
        characters: これまでに確定している人物名。

    Returns:
        整形した文字列。書けるものが無ければ空文字。
    """
    roster = list(characters or ())
    repaired: list[dict] = []

    for entry in entries or ():
        word = taxonomy.resolve(entry.get("emotion", ""))
        if not word:
            continue
        repaired.append({
            "subjects": [
                normalize_person(name, roster)
                for name in (entry.get("subjects") or ())
            ],
            "emotion": word,
            "objects": [
                normalize_person(name, roster)
                for name in (entry.get("objects") or ())
            ],
        })

    return format_emotions(repaired)
