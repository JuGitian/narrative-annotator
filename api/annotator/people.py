"""主語・目的語に使う人物名の扱い。

名簿（_characters シート）を人手で用意しなくても分析できるようにする。
モデルには作中の呼びかけや名札から実名を読み取らせ、読み取れない人物
には一意な識別子（男性1・医師1 など）を与えて、「誰が誰に何をしたか」の
区別だけは保つ。

読み取った名前はそのまま名簿になるため、表記ゆれを寄せる必要がある
（「斉藤」と「斉藤さん」が別人になると集計が壊れる）。normalize_person
が既知の名前へ寄せ、collect_new_characters が名簿への追記分を返す。

識別子は作品内で一貫している必要がある（第1話の「医師1」と第2話の
「医師1」が別人だと分析にならない）。チャンクをまたいで同じ名簿を渡し、
後から人間が実名へ置き換えられるよう暫定の枠として扱う。
"""

from collections.abc import Sequence

# 名前が分からない人物に割り当てる種別。見た目や役割で区別できるもの
PERSON_KINDS = ("男性", "女性", "医師", "看護師", "患者", "子ども")

# 種別ごとに用意する枠の数
DEFAULT_SLOTS_PER_KIND = 4

# どうしても判別できない場合の逃げ道
UNKNOWN_PERSON = "不明"

# Vertex AI の構造化出力における enum の上限
ENUM_LIMIT = 225


def build_person_options(
    characters: Sequence[str], slots_per_kind: int = DEFAULT_SLOTS_PER_KIND
) -> list[str]:
    """主語・目的語の選択肢を作る。

    既知の登場人物を先に並べ、続けて名前が分からない人物用の識別子
    （男性1・医師1 など）、最後に「不明」を置く。モデルには「まず名簿の
    実名、無理なら識別子、それも無理なら不明」の順で選ばせる。

    Args:
        characters: 名簿にある人物名。
        slots_per_kind: 種別ごとに用意する枠の数。

    Returns:
        重複の無い選択肢。enum の上限を超えないよう切り詰める。
    """
    options: list[str] = []
    seen: set[str] = set()

    def add(name: str) -> None:
        if name and name not in seen:
            seen.add(name)
            options.append(name)

    for name in characters:
        add(str(name).strip())

    for kind in PERSON_KINDS:
        for number in range(1, slots_per_kind + 1):
            add(f"{kind}{number}")

    add(UNKNOWN_PERSON)

    if len(options) <= ENUM_LIMIT:
        return options
    # 上限を超える場合も「不明」は必ず残す（逃げ道が無いと破綻する）
    return options[: ENUM_LIMIT - 1] + [UNKNOWN_PERSON]


# 名前の後ろに付く敬称。既知の名前に寄せるときだけ取り除く
# （「お母さん」のように敬称に見えて名前の一部である場合があるため）
HONORIFICS = ("さん", "くん", "君", "ちゃん", "先生", "様", "氏", "さま")


def normalize_person(name: str, known: Sequence[str]) -> str:
    """人物名の表記を既知の名前へ寄せる。

    Args:
        name: モデルが返した名前。
        known: これまでに確定している人物名。

    Returns:
        既知の名前に一致すればその表記。しなければ前後の空白を除いた
        入力そのまま。空文字は空文字のまま返す。
    """
    cleaned = str(name).strip()
    if not cleaned:
        return ""

    known_set = {str(item).strip() for item in known}
    if cleaned in known_set:
        return cleaned

    for honorific in HONORIFICS:
        if not cleaned.endswith(honorific):
            continue
        base = cleaned[: -len(honorific)]
        # 敬称を外した形が既知のときだけ寄せる。名簿に無いなら
        # 「お母さん」のような呼称を壊してしまうので触らない
        if base in known_set:
            return base

    return cleaned


def collect_new_characters(
    names: Sequence[str], known: Sequence[str]
) -> list[str]:
    """名簿にまだ無い人物名を、出現順で重複なく返す。

    Args:
        names: モデルが返した名前の列。
        known: これまでに確定している人物名。

    Returns:
        名簿へ追記すべき名前。「不明」と空文字は人物名ではないので除く。
    """
    known_set = {str(item).strip() for item in known}
    found: list[str] = []
    for raw in names:
        name = normalize_person(raw, known_set)
        if not name or name == UNKNOWN_PERSON or name in known_set:
            continue
        known_set.add(name)
        found.append(name)
    return found
