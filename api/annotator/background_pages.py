"""ページの画像から背景史を付ける PoC の純粋関数（JUL-667）。API は呼ばない。

漫画の 1 話分のページ画像（コマに読み順の番号を焼き込んだもの）を順番に見せ、
シーンの区切り・背景史の有無・4 要素の大小・根拠のページとコマ・確信度を出させる。
語は既存の語彙だけを使い、語彙外の語は値に入れずに印にする（background_llm と同じ検査）。
結果は人が確かめる表（未確認）にする。
"""

from __future__ import annotations

from typing import Collection, Sequence

from api.annotator.background_llm import (
    BACKGROUND_ELEMENT_KEYS,
    _element_schema,
    _example_text,
    review_element,
    _vocabulary_text,
)

# 1 枚の画像の入力トークンの見込み（上に丸めた値。長辺 1400px のページで約 1,100〜1,300）
IMAGE_TOKENS = 1300
# 指示文・出力の形など、文字の見込みに足す分
PROMPT_FIXED_TOKENS = 300

PAGES_SYSTEM_PROMPT = """\
あなたは物語構造分析の専門家です。日本の漫画の 1 話分のページを順番に読み、
シーンに区切って、各シーンが登場人物の「背景史」に当たるかを判断します。

【読み方】
- 日本の漫画なので、コマは右上から左下へ読みます
- 各ページのコマには、読み順の番号が赤字で振ってあります。根拠はこの番号で示してください

【背景史とは】
- 本編に出てくる人物が、本編より前に経験してきた出来事を、ここでは背景史と呼びます
- シーンが、ある人物の過去の出来事を描いたり（回想・夢・語り）、思い出させたり、
  その過去が今の言動に響いていることを示したりするとき、そのシーンはその人物の背景史に当たります
- 多くのシーンは背景史に当たりません。絵やセリフに手がかりが無いときは、無理に付けないでください
- 経歴・学歴・肩書に触れただけのシーンや、本編の中の少し前の出来事を思い出すだけのシーンは、背景史に当たりません

【出すもの】
- シーンは、場所・時間・話題が変わる所で細かめに区切ります（目安は 1〜2 ページ）。scene_no は 1 から順に振り、
  start_page と end_page はそのシーンの最初と最後のページ番号です。すべてのページをどこかのシーンに入れてください
- summary は、そのシーンで起きることを 40 字以内で
- 背景史に当たるなら has_background を true にし、links に人物ごとに 1 つずつ書きます
  - subject は背景史の主体の人物（作中の呼び名。分からなければ「男性1」のように）
  - chain_name は、その人物の過去の出来事の短い名前。同じ人物の同じ過去には、どのシーンでも同じ subject と chain_name を使います（名前が分かる人物は名前で）
  - 4 要素の大・小カテゴリは「大 > 小」の組で、選択肢のとおり一字一句そのまま選びます。
    小のある大を選ぶときは、必ずその下の小を 1 つ以上、組にして選びます。当てはまる語が無い要素は空の配列にします
  - depicted_in_story は、その過去の出来事そのものが本編の場面として描かれていれば true（この話の前のページや、
    前の話で描かれた出来事を思い出す場合）、本編より前の出来事なら false
  - evidence は根拠のページ番号とコマ番号（1〜3 個）
  - reason は判断の理由を 80 字以内で。confidence は確信度 0〜1（迷ったら低く。後で人が確かめます）
- 当たらないなら has_background を false にし、links は空にします
"""


def build_pages_schema(vocab: dict) -> dict:
    """出力の型。シーンごとに区切り・要約・背景史の有無と、人物ごとの候補。"""
    elements = {
        key: _element_schema(vocab["elements"].get(key) or {"majors": [], "minors": {}})
        for key in BACKGROUND_ELEMENT_KEYS
    }
    evidence = {
        "type": "object",
        "properties": {"page": {"type": "integer"}, "panel": {"type": "integer"}},
        "required": ["page", "panel"],
    }
    link = {
        "type": "object",
        "properties": {
            "subject": {"type": "string"},
            "chain_name": {"type": "string"},
            **elements,
            "depicted_in_story": {"type": "boolean"},
            "evidence": {"type": "array", "items": evidence},
            "reason": {"type": "string"},
            "confidence": {"type": "number"},
        },
        "required": ["subject", "chain_name", *BACKGROUND_ELEMENT_KEYS, "depicted_in_story", "evidence", "reason", "confidence"],
    }
    scene = {
        "type": "object",
        "properties": {
            "scene_no": {"type": "integer"},
            "start_page": {"type": "integer"},
            "end_page": {"type": "integer"},
            "summary": {"type": "string"},
            "has_background": {"type": "boolean"},
            "links": {"type": "array", "items": link},
        },
        "required": ["scene_no", "start_page", "end_page", "summary", "has_background", "links"],
    }
    return {"type": "object", "properties": {"scenes": {"type": "array", "items": scene}}, "required": ["scenes"]}


def build_pages_prompt(work: str, vocab: dict, examples: Sequence[dict], pages: Sequence[dict],
                       scenes: Sequence[dict] | None = None, previous: Sequence[dict] | None = None) -> str:
    """画像の前に置く文。作品名・ページの並び・語彙・見本（ほかの作品の人の分類）。

    Args:
        work: 作品名。
        vocab: 背景史の語彙（background_llm と同じ形）。
        examples: 見本。background_llm の見本と同じ形（分類の付け方の見本で、このページとは別の作品）。
        pages: ページの並び。{page: ページ番号, panels: コマの数}。画像はこの順に続く。
        scenes: シーンの区切り（{scene_no, start_page, end_page}）。渡すと、区切りは変えずに番号ごとに判断させる。
        previous: 前の話の引き継ぎ（carry_over の戻り値の並び）。何話にもまたがる連鎖を同じ名前でつなぐため。
    """
    lines = [
        f"作品: {work}",
        "これから次のページの画像を、この順に見せます:",
        "、".join(f"{p['page']} ページ（コマ {p['panels']}）" for p in pages),
        "",
        "【背景史の語彙】",
        _vocabulary_text(vocab),
    ]
    if previous:
        lines += ["", "【これまでの話】（画像は見せません。要約と、すでに見つかった背景史の連鎖です）"]
        lines += [f"{p['episode']}: " + "／".join(p["summaries"]) for p in previous]
        chains = list(dict.fromkeys(f"{c['subject']}: {c['chain_name']}" + ("（本編で描かれた出来事）" if c.get("in_story") else "")
                                    for p in previous for c in p["chains"]))
        if chains:
            lines += ["これまでの連鎖（同じ過去の出来事なら、同じ連鎖名を使ってください）:"] + chains
    if scenes:
        lines += ["", "【シーンの区切り】この区切りは変えずに、番号ごとに 1 つずつ答えてください"
                  "（scene_no はこの番号、start_page と end_page はこの表のとおり）:"]
        lines += [f"S{s['scene_no']}: {s['start_page']}〜{s['end_page']} ページ" for s in scenes]
    if examples:
        lines += ["", "【分類の付け方の見本（ほかの作品で人が付けたもの。この作品のページではありません）】"]
        lines += [_example_text(example) for example in examples]
    return "\n".join(lines)


def chunk_scenes(scenes: Sequence[dict], max_pages: int) -> list[list[dict]]:
    """シーンの区切りを、ページの数が max_pages の内に収まるまとまりに分ける（シーンは分けない）。

    1 回に見せるページを減らすため（Claude Opus 5.6 は 58 ページを 1 回で見せると、型どおりに答えられなかった）。
    上限より長いシーンは、それだけで 1 まとまりにする。
    """
    chunks: list[list[dict]] = []
    for scene in sorted(scenes, key=lambda s: s["scene_no"]):
        if chunks and scene["end_page"] - chunks[-1][0]["start_page"] + 1 <= max_pages:
            chunks[-1].append(scene)
        else:
            chunks.append([scene])
    return chunks


CHAIN_SIMILARITY = 0.8


def unify_chains(scenes: Sequence[dict]) -> tuple[list[dict], list[dict]]:
    """連鎖名がほぼ同じもの（似た度合いが CHAIN_SIMILARITY 以上）を、いちばん多く使われた主体と連鎖名にそろえる。

    1 回の呼び出しの中でも、同じ過去の出来事に別の呼び名（「男性」と名前など）や言い回しが付くことがあるため
    （JUL-667 の第 7 話）。元の並びは書き換えない。

    Returns:
        (そろえたシーンの並び, [{from: (主体, 連鎖名), to: (主体, 連鎖名), scenes: [シーン番号]}])
    """
    from collections import Counter
    from difflib import SequenceMatcher

    counts = Counter((l["subject"], l["chain_name"]) for s in scenes for l in s["links"])
    target: dict[tuple[str, str], tuple[str, str]] = {}
    for key, _ in counts.most_common():
        if key in target:
            continue
        target[key] = key
        for other in counts:
            if other not in target and SequenceMatcher(None, key[1], other[1]).ratio() >= CHAIN_SIMILARITY:
                target[other] = key
    unified, merged = [], {}
    for scene in scenes:
        links = []
        for link in scene["links"]:
            key = (link["subject"], link["chain_name"])
            to = target[key]
            if to != key:
                merged.setdefault((key, to), []).append(scene["scene_no"])
            links.append({**link, "subject": to[0], "chain_name": to[1]})
        unified.append({**scene, "links": links})
    return unified, [{"from": f, "to": t, "scenes": n} for (f, t), n in merged.items()]


def carry_over(episode: str, scenes: Sequence[dict]) -> dict:
    """前の話の答えから、次の話へ渡すもの（要約と、主体ごとの連鎖名）を作る。

    Args:
        episode: 話の名前（例: 「第 1 話」）。
        scenes: parse_pages_response の戻り値。

    Returns:
        {episode, summaries: 空でない要約の並び, chains: 重なりを除いた {subject, chain_name, in_story} の並び}
        in_story は、その連鎖のどこかで、本編で描かれた出来事とされたか。
    """
    chains: list[dict] = []
    for scene in scenes:
        for link in scene["links"]:
            found = next((c for c in chains
                          if (c["subject"], c["chain_name"]) == (link["subject"], link["chain_name"])), None)
            if found is None:
                chains.append({"subject": link["subject"], "chain_name": link["chain_name"],
                               "in_story": bool(link.get("depicted_in_story"))})
            elif link.get("depicted_in_story"):
                found["in_story"] = True
    return {"episode": episode, "summaries": [s["summary"] for s in scenes if s["summary"]], "chains": chains}


def estimate_pages_input_tokens(image_count: int, text: str) -> int:
    """入力トークンの見込み（上に丸める）。画像は 1 枚 IMAGE_TOKENS、文字は UTF-8 のバイト数。"""
    return image_count * IMAGE_TOKENS + len(text.encode("utf-8")) + PROMPT_FIXED_TOKENS


def parse_pages_response(data: dict, vocab: dict, pages: Sequence[dict],
                         given: Sequence[dict] | None = None) -> list[dict]:
    """答えを検査して整える。

    - 語彙外の語は値に入れず review に印を付ける
    - 根拠は、見せたページと、そのページにあるコマの番号だけを残す
    - 背景史が有りでも候補が 1 つも無ければ、無しとして扱う

    - 区切り（given）を渡したときは、そのページを使い、無い番号の答えは捨て、答えの無いシーンは無しで埋める

    Raises:
        ValueError: シーンのページが見せた範囲の外のとき。
    """
    panels = {int(p["page"]): int(p["panels"]) for p in pages}
    first, last = min(panels), max(panels)
    given_pages = {int(s["scene_no"]): (int(s["start_page"]), int(s["end_page"])) for s in given or []}
    scenes: list[dict] = []
    for raw in data.get("scenes", []):
        if given is not None:
            number = int(raw["scene_no"])
            if number not in given_pages or any(s["scene_no"] == number for s in scenes):
                continue
            raw = {**raw, "start_page": given_pages[number][0], "end_page": given_pages[number][1]}
        start, end = int(raw["start_page"]), int(raw["end_page"])
        if not (first <= start <= end <= last):
            raise ValueError(f"シーン {raw.get('scene_no')} のページが見せた範囲の外です: {start}〜{end}")
        links = []
        for raw_link in raw.get("links", []) if raw.get("has_background") else []:
            link: dict = {"subject": str(raw_link.get("subject", "")).strip(),
                          "chain_name": str(raw_link.get("chain_name", "")).strip()}
            review: list[dict] = []
            for key in BACKGROUND_ELEMENT_KEYS:
                majors, minors, marks = review_element(vocab, key, raw_link.get(key) or {})
                link[key] = {"majors": majors, "minors": minors}
                review += marks
            link["evidence"] = [
                {"page": int(e["page"]), "panel": int(e["panel"])}
                for e in raw_link.get("evidence", [])
                if int(e["page"]) in panels and 1 <= int(e["panel"]) <= panels[int(e["page"])]
            ]
            link["depicted_in_story"] = raw_link.get("depicted_in_story") is True
            link["reason"] = str(raw_link.get("reason", "")).strip()
            link["confidence"] = min(1.0, max(0.0, float(raw_link.get("confidence", 0))))
            link["review"] = review
            links.append(link)
        scenes.append({
            "scene_no": int(raw["scene_no"]), "start_page": start, "end_page": end,
            "summary": str(raw.get("summary", "")).strip(), "has_background": bool(links), "links": links,
        })
    if given is not None:
        answered = {s["scene_no"] for s in scenes}
        scenes += [{"scene_no": number, "start_page": start, "end_page": end, "summary": "",
                    "has_background": False, "links": []}
                   for number, (start, end) in given_pages.items() if number not in answered]
        scenes.sort(key=lambda s: s["scene_no"])
    return scenes


REVIEW_HEADERS = [
    "シーン", "開始ページ", "終了ページ", "要約", "背景史", "主体", "連鎖名",
    "物語内容大", "物語内容小", "描写手法大", "描写手法小", "機能大", "機能小", "受容過程大", "受容過程小",
    "根拠", "確信度", "理由", "語彙外", "小カテゴリ未決", "人の判定", "人の備考", "確認済", "作品",
    # 承認者の返事（含める・含めない）で数え方を切り替えるための印。人の列の位置を変えないよう末尾に置く
    "作中の出来事",
]
_ELEMENT_COLUMNS = {"content": "物語内容", "method": "描写手法", "function": "機能", "acceptance": "受容過程"}


_MARK_LABELS = {"unknown_major": "語彙に無い大", "unknown_minor": "語彙に無い小", "other_element": "別の要素の語",
                "missing_parent": "親の大が無い小", "wrong_parent": "親の大が違う"}


def _mark_text(mark: dict) -> str:
    """印を、種類の分かる文にする（語彙に無い語と、親の大が違う語を見分けるため）。"""
    text = f"{_MARK_LABELS.get(mark['kind'], mark['kind'])}: {mark['word']}"
    return text + (f"（正しい大: {mark['expected']}）" if mark.get("expected") else "")


def minor_undecided(scenes: Sequence[dict]) -> list[dict]:
    """小カテゴリが決まらなかったシーンと、その（要素, 大）の並び。選び直させる対象。"""
    found = []
    for scene in scenes:
        items = list(dict.fromkeys((m["element"], m["word"]) for link in scene["links"] for m in link["review"]
                                   if m["kind"] == "minor_undecided"))
        if items:
            found.append({"scene_no": scene["scene_no"], "start_page": scene["start_page"],
                          "end_page": scene["end_page"], "items": items})
    return found


def build_minor_retry_prompt(work: str, vocab: dict, pages: Sequence[dict], undecided: Sequence[dict]) -> str:
    """小の決まらなかったシーンだけを選び直させる文。そのシーンのページだけを見せる前提。"""
    lines = [
        f"作品: {work}",
        "前の答えで、小カテゴリのある大カテゴリを選んだのに、その下の小カテゴリが選ばれていないシーンがあります。",
        "これから次のページの画像を、この順に見せます:",
        "、".join(f"{p['page']} ページ（コマ {p['panels']}）" for p in pages),
        "",
        "【選び直すシーン】次のシーンだけを、前と同じ形で答え直してください。"
        "挙げた大を残すなら、その下の小を「大 > 小」の組で必ず選んでください。当てはまる小が無ければ、その大を外してください:",
    ]
    for scene in undecided:
        lines.append(f"S{scene['scene_no']}: {scene['start_page']}〜{scene['end_page']} ページ")
        for key, major in scene["items"]:
            minors = ((vocab["elements"].get(key) or {}).get("minors") or {}).get(major, [])
            lines.append(f"  - {_ELEMENT_COLUMNS[key]}の大「{major}」の下の小: {'、'.join(minors)}")
    lines += ["", "【背景史の語彙】", _vocabulary_text(vocab)]
    return "\n".join(lines)


def merge_minor_retry(scenes: Sequence[dict], retried: Sequence[dict]) -> list[dict]:
    """選び直しの答えで、小が決まったシーンの候補だけを入れ替える。要約と区切りは元のまま。"""
    decided = {s["scene_no"]: s for s in retried if s["links"] and not minor_undecided([s])}
    return [{**scene, "links": decided[scene["scene_no"]]["links"], "has_background": True}
            if scene["scene_no"] in decided else scene for scene in scenes]


# 表の「小カテゴリ未決」の列に出す印。大も決まらなかった物語内容は、語を「未決」にして同じ列に出す
_UNDECIDED_KINDS = ("minor_undecided", "content_undecided")


def _pair_texts(element: dict) -> list[str]:
    """要素の値を「大 > 小」の並びにする。小の無い大は大だけ。"""
    minors = list(element["minors"])
    return [f"{major} > {minors.pop(0)}" if minors else major for major in element["majors"]]


def content_missing(scenes: Sequence[dict], disclose_majors: Collection[str]) -> list[dict]:
    """背景史を明かす描写手法の大を選んだのに、物語内容が空の連鎖の並び。選び直させる対象。

    人の分析では、背景史を明かす行の物語内容はおよそ 8 割が埋まっているため（JUL-667）。
    明かさない行（暗示だけなど）は人もふつう空にするので、対象にしない。
    """
    return [{"scene_no": scene["scene_no"], "start_page": scene["start_page"], "end_page": scene["end_page"],
             "subject": link["subject"], "chain_name": link["chain_name"]}
            for scene in scenes for link in scene["links"]
            if not link["content"]["majors"] and set(link["method"]["majors"]) & set(disclose_majors)]


def chain_content_hints(scenes: Sequence[dict]) -> dict[tuple[str, str], list[str]]:
    """連鎖（主体, 連鎖名）ごとに、ほかのシーンで選んだ物語内容の「大 > 小」を重ねずに集める。"""
    hints: dict[tuple[str, str], list[str]] = {}
    for scene in scenes:
        for link in scene["links"]:
            pairs = hints.setdefault((link["subject"], link["chain_name"]), [])
            pairs += [p for p in _pair_texts(link["content"]) if p not in pairs]
    return {key: pairs for key, pairs in hints.items() if pairs}


def build_content_retry_prompt(work: str, vocab: dict, pages: Sequence[dict], targets: Sequence[dict],
                               hints: dict[tuple[str, str], list[str]]) -> str:
    """物語内容が空の連鎖だけを選び直させる文。そのシーンのページだけを見せる前提。"""
    lines = [
        f"作品: {work}",
        "前の答えで、背景史を明かす描写手法を選んだのに、物語内容が選ばれていない連鎖があります。",
        "これから次のページの画像を、この順に見せます:",
        "、".join(f"{p['page']} ページ（コマ {p['panels']}）" for p in pages),
        "",
        "【選び直す連鎖】次のシーンを前と同じ形で答え直し、挙げた連鎖の物語内容を「大 > 小」の組で選んでください。"
        "主体と連鎖名は変えません。画像から明かされた過去の中身が読み取れなければ、物語内容は空のままにしてください:",
    ]
    for target in targets:
        lines.append(f"S{target['scene_no']}: {target['start_page']}〜{target['end_page']} ページ・"
                     f"{target['subject']}「{target['chain_name']}」")
        used = hints.get((target["subject"], target["chain_name"]))
        if used:
            lines.append(f"  - 同じ連鎖のほかのシーンで選んだ物語内容（参考）: {'、'.join(used)}")
    lines += ["", "【背景史の語彙】", _vocabulary_text(vocab)]
    return "\n".join(lines)


def merge_content_retry(scenes: Sequence[dict], targets: Sequence[dict], retried: Sequence[dict]) -> list[dict]:
    """選び直しで物語内容が決まった連鎖は、物語内容とその印だけを入れ替える。決まらなければ未決の印を付ける。"""
    wanted = {(t["scene_no"], t["subject"], t["chain_name"]) for t in targets}
    answers: dict[tuple, dict] = {}
    for scene in retried:
        for link in scene["links"]:
            if link["content"]["majors"]:
                answers.setdefault((scene["scene_no"], link["chain_name"]), link)
    merged = []
    for scene in scenes:
        links = []
        for link in scene["links"]:
            if (scene["scene_no"], link["subject"], link["chain_name"]) not in wanted:
                links.append(link)
                continue
            answer = answers.get((scene["scene_no"], link["chain_name"]))
            kept = [m for m in link["review"] if m["element"] != "content"]
            if answer is None:
                links.append({**link, "review": kept + [{"kind": "content_undecided", "element": "content",
                                                          "word": "未決"}]})
                continue
            links.append({**link, "content": answer["content"],
                          "review": kept + [m for m in answer["review"] if m["element"] == "content"]})
        merged.append({**scene, "links": links})
    return merged


def review_rows(work: str, scenes: Sequence[dict], panel_ids: dict[tuple[int, int], str]) -> list[list]:
    """人が確かめる表の行。背景史の無いシーンも 1 行にする（見落としを付けられるように）。

    人の判定（正しい・違う・見落とし）と人の備考は空。確認済は FALSE。

    Args:
        work: 作品名。
        scenes: parse_pages_response の結果。
        panel_ids: (ページ, コマの読み順) → panel_id。根拠にコマの ID を添える。
    """
    rows: list[list] = []
    for scene in scenes:
        base = {"シーン": scene["scene_no"], "開始ページ": scene["start_page"], "終了ページ": scene["end_page"],
                "要約": scene["summary"], "人の判定": "", "人の備考": "", "確認済": False, "作品": work}
        if not scene["links"]:
            rows.append([{**base, "背景史": "無し"}.get(h, "") for h in REVIEW_HEADERS])
            continue
        for link in scene["links"]:
            values = {**base, "背景史": "有り", "主体": link["subject"], "連鎖名": link["chain_name"],
                      "根拠": ", ".join(
                          f"{e['page']}-{e['panel']}" + (f"（{panel_ids[(e['page'], e['panel'])]}）"
                                                         if (e["page"], e["panel"]) in panel_ids else "")
                          for e in link["evidence"]),
                      "確信度": link["confidence"], "理由": link["reason"],
                      "作中の出来事": "作中" if link.get("depicted_in_story") else "",
                      "語彙外": ", ".join(_mark_text(m) for m in link["review"] if m["kind"] not in _UNDECIDED_KINDS),
                      "小カテゴリ未決": ", ".join(f"{_ELEMENT_COLUMNS[m['element']]}: {m['word']}"
                                           for m in link["review"] if m["kind"] in _UNDECIDED_KINDS)}
            for key, label in _ELEMENT_COLUMNS.items():
                values[label + "大"] = ",".join(link[key]["majors"])
                values[label + "小"] = ",".join(link[key]["minors"])
            rows.append([values.get(h, "") for h in REVIEW_HEADERS])
    return rows


def _box(text: str) -> list[float] | None:
    """「x,y,w,h」（正規化 0〜1）を数の並びにする。読めなければ None。"""
    try:
        values = [float(v) for v in str(text).split(",")]
    except ValueError:
        return None
    return values if len(values) == 4 else None


def pages_from_panels(rows: Sequence[dict], first: int, last: int) -> tuple[list[dict], dict[tuple[int, int], str]]:
    """コマのシートの行から、ページごとのコマの枠（読み順）と panel_id の対応を作る。

    枠は人が直した bbox_final を先に使い、無ければ bbox_ai。論理削除の行は除く。
    コマの番号は、ページの中で読み順に 1 から振り直す（画像に焼き込む番号と同じ）。

    Args:
        rows: 見出しの名前をキーにしたコマの行（ページ・order・panel_id・bbox_ai・bbox_final・deleted）。
        first: 最初のページ番号。
        last: 最後のページ番号（含む）。

    Returns:
        (ページの並び {page, panels, boxes}, (ページ, 番号) → panel_id)。
    """
    by_page: dict[int, list[tuple[float, list[float], str]]] = {}
    for row in rows:
        if str(row.get("deleted", "")).upper() == "TRUE":
            continue
        try:
            page = int(str(row.get("ページ", "")).strip())
        except ValueError:
            continue
        if not first <= page <= last:
            continue
        box = _box(row.get("bbox_final", "")) or _box(row.get("bbox_ai", ""))
        if box is None:
            continue
        by_page.setdefault(page, []).append((float(row.get("order") or 0), box, str(row.get("panel_id", ""))))
    pages: list[dict] = []
    ids: dict[tuple[int, int], str] = {}
    for page in range(first, last + 1):
        panels = sorted(by_page.get(page, []), key=lambda item: item[0])
        for number, (_, _, panel_id) in enumerate(panels, start=1):
            ids[(page, number)] = panel_id
        pages.append({"page": page, "panels": len(panels), "boxes": [box for _, box, _ in panels]})
    return pages, ids
