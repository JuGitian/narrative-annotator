"""小説の画像・PDF の文字起こし（api/novel/transcribe.py）のテスト。

本文は架空の短文。モデルは偽の応答に差し替え、Vertex AI は呼ばない。
"""

import io
import json
from types import SimpleNamespace

import pytest
from PIL import Image

from api.novel import transcribe
from api.novel.ingest import document_to_dict
from api.novel.transcribe import (
    Block,
    PageText,
    PageTranscriber,
    TranscriptionError,
    load_page_images,
    needs_transcription,
    pages_to_aozora,
    parse_page_text,
    split_spread,
    transcribe_document,
)


def _image_bytes(image: Image.Image, fmt: str = "PNG") -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format=fmt)
    return buffer.getvalue()


def _spread() -> Image.Image:
    """左が黒寄り（60）、右が白寄り（200）の見開き。"""
    image = Image.new("L", (400, 280), 200)
    image.paste(60, (0, 0, 200, 280))
    return image


def _pdf(*pages: Image.Image) -> bytes:
    buffer = io.BytesIO()
    pages[0].save(buffer, format="PDF", save_all=True, append_images=pages[1:])
    return buffer.getvalue()


def _answer(*blocks: tuple[str, str], continues: bool = False) -> str:
    return json.dumps({
        "continues_from_previous": continues,
        "blocks": [{"kind": kind, "text": text} for kind, text in blocks],
    }, ensure_ascii=False)


class TestNeedsTranscription:
    @pytest.mark.parametrize("name", ["a.pdf", "a.PNG", "a.jpg", "a.jpeg", "a.webp"])
    def test_images_and_pdf(self, name: str) -> None:
        assert needs_transcription(name)

    @pytest.mark.parametrize("name", ["a.txt", "a.epub", "a"])
    def test_other_formats(self, name: str) -> None:
        assert not needs_transcription(name)


class TestSplitSpread:
    def test_spread_is_split_and_the_right_page_comes_first(self) -> None:
        right, left = split_spread(_spread())

        assert right.getpixel((right.width - 1, 0)) == 200
        assert left.getpixel((0, 0)) == 60
        assert right.width + left.width == 400

    def test_single_page_is_kept(self) -> None:
        assert len(split_spread(Image.new("L", (280, 400), 255))) == 1

    def test_cuts_at_the_whitest_column_near_the_center(self) -> None:
        # 中央（200）に文字があり、のど（空白）が 206 にある
        image = Image.new("L", (400, 280), 255)
        image.paste(0, (190, 0, 204, 280))
        image.paste(0, (208, 0, 220, 280))

        right, left = split_spread(image)

        assert 204 <= left.width <= 208

    def test_blank_gutter_is_cut_at_the_center(self) -> None:
        right, left = split_spread(Image.new("L", (400, 280), 255))

        assert right.width == left.width == 200


class TestLoadPageImages:
    def test_pdf_pages_are_rendered_in_reading_order(self) -> None:
        pages = load_page_images(_pdf(_spread(), Image.new("L", (280, 400), 120)), "a.pdf")

        shades = [page.getpixel((page.width // 2, page.height // 2)) for page in pages]
        assert shades == pytest.approx([200, 60, 120], abs=5)

    def test_page_range_selects_pdf_pages(self) -> None:
        data = _pdf(*[Image.new("L", (280, 400), shade) for shade in (50, 120, 220)])

        pages = load_page_images(data, "a.pdf", page_range=(2, 2))

        assert [page.getpixel((9, 9)) for page in pages] == pytest.approx([120], abs=5)

    def test_transparent_background_becomes_white(self) -> None:
        image = Image.new("RGBA", (28, 40), (0, 0, 0, 0))

        assert load_page_images(_image_bytes(image), "a.png")[0].getpixel((5, 5)) == 255

    def test_exif_rotation_is_applied(self) -> None:
        image = Image.new("L", (400, 280), 255)
        exif = Image.Exif()
        exif[0x0112] = 6  # 時計回りに 90 度回して見る
        buffer = io.BytesIO()
        image.save(buffer, format="JPEG", exif=exif)

        pages = load_page_images(buffer.getvalue(), "a.jpg")

        assert [page.size for page in pages] == [(280, 400)]

    def test_large_pages_are_shrunk(self) -> None:
        page = load_page_images(_image_bytes(Image.new("L", (2800, 4000), 255)), "a.png")[0]

        assert page.height == transcribe.PAGE_LONG_EDGE

    @pytest.mark.parametrize("name", ["a.png", "a.pdf"])
    def test_broken_file_raises_value_error(self, name: str) -> None:
        with pytest.raises(ValueError):
            load_page_images(b"broken", name)

    def test_page_range_outside_the_pdf_raises(self) -> None:
        with pytest.raises(ValueError, match="ページ"):
            load_page_images(_pdf(_spread()), "a.pdf", page_range=(5, 6))

    def test_too_many_pages_ask_for_a_page_range(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(transcribe, "MAX_PAGES_PER_CALL", 3)

        with pytest.raises(ValueError, match="page_range"):
            load_page_images(_pdf(_spread(), _spread()), "a.pdf")


class TestParsePageText:
    def test_reads_blocks(self) -> None:
        page = parse_page_text(_answer(("heading", "一"), ("body", "　太郎。"), continues=True))

        assert page == PageText((Block("heading", "一"), Block("body", "　太郎。")), True)

    @pytest.mark.parametrize("text", [None, "", '{"blocks": [{"kind": "bo', "[]", '{"x": 1}'])
    def test_broken_answer_raises(self, text: str | None) -> None:
        with pytest.raises(TranscriptionError):
            parse_page_text(text)


class TestPagesToAozora:
    def test_paragraph_across_pages_is_joined(self) -> None:
        text = pages_to_aozora([
            PageText((Block("body", "太郎は峠を"),)),
            PageText((), False),  # 挿絵だけのページ
            PageText((Block("body", "越えた。"), Block("body", "「着いた。」")), True),
        ], "架空の峠")

        assert text.split("\n") == ["架空の峠", "", "太郎は峠を越えた。", "「着いた。」"]

    def test_continuation_is_not_joined_to_a_heading_or_break(self) -> None:
        text = pages_to_aozora([
            PageText((Block("heading", "一"),)),
            PageText((Block("body", "朝。"), Block("break", "")), True),
            PageText((Block("body", "夜。"),), True),
        ], "題")

        assert text.split("\n")[2:] == ["［＃大見出し］一［＃大見出し終わり］", "朝。", "", "夜。"]

    @pytest.mark.parametrize(("last", "first"), [
        ("太郎は峠に着いた。", "「待とう。」"),  # かぎ括弧で始まるなら、続きではない
        ("「待とう。」", "太郎は座った。"),  # 会話の段落は終わっている
    ])
    def test_wrong_continuation_around_dialogue_is_ignored(self, last: str, first: str) -> None:
        text = pages_to_aozora([
            PageText((Block("body", last),)), PageText((Block("body", first),), True),
        ], "題")

        assert text.split("\n")[2:] == [last, first]

    @pytest.mark.parametrize(("last", "first", "joined"), [
        # 文がページの最後の字で終わるのは、段落が終わるときがほとんど。モデルはどちらでも「続き」と答える
        ("太郎は峠に着いた。", "次の朝になった。", False),
        ("太郎は｜峠《とうげ》", "に着いた。", True),
        # 会話が閉じていなければ、文が終わっていても続き
        ("「待て。", "行くな。」", True),
    ])
    def test_モデルが続きと答えたページの頭(self, last: str, first: str, joined: bool) -> None:
        text = pages_to_aozora([
            PageText((Block("body", last),)), PageText((Block("body", first),), True),
        ], "題")

        assert text.split("\n")[2:] == ([last + first] if joined else [last, first])

    def test_dialogue_across_pages_is_joined(self) -> None:
        text = pages_to_aozora([
            PageText((Block("body", "「峠で"),)), PageText((Block("body", "待とう。」"),), True),
        ], "題")

        assert text.split("\n")[2:] == ["「峠で待とう。」"]

    def test_newlines_note_marks_and_rules_do_not_break_the_format(self) -> None:
        text = pages_to_aozora([
            PageText((Block("body", "山\nの［＃上］"), Block("body", "-" * 20), Block("body", " "))),
        ], "題\n名")

        assert text.split("\n") == ["題 名", "", "山の［上］"]

    @pytest.mark.parametrize(("written", "expected"), [
        # モデルはルビの付く字を ｜ の前にも書くことがある（2026-12-25 の測定で 19 か所）
        ("巳之助は駄賃｜駄賃《だちん》の十五銭", "巳之助は｜駄賃《だちん》の十五銭"),
        ("椿｜椿《つばき》の花", "｜椿《つばき》の花"),
        # ｜ の前が付く字と違えば触らない
        ("大野｜原《はら》", "大野｜原《はら》"),
        ("｜駄賃《だちん》", "｜駄賃《だちん》"),
        # 本文に同じ語が続くだけ（ルビではない）なら触らない
        ("先生先生のおかげ", "先生先生のおかげ"),
    ])
    def test_ruby_base_written_twice_is_kept_once(self, written: str, expected: str) -> None:
        text = pages_to_aozora([PageText((Block("body", written),))], "題")

        assert text.split("\n")[2] == expected

    @pytest.mark.parametrize(("written", "expected"), [
        # 読みを ｜ の後に書き、《》を空か点だけにした形
        ("古い障子｜しょうじ《》をあけた", "古い障子《しょうじ》をあけた"),
        ("提燈｜ちょうちん《　》を持つ", "提燈《ちょうちん》を持つ"),
        ("彼は地団駄｜，じだんだ《・・・》を踏む", "彼は地団駄《じだんだ》を踏む"),
        # 《》の代わりに ≪≫ で書いた形
        ("水を掬≪すく≫って飲む", "水を掬《すく》って飲む"),
        # 閉じない《。後ろに別のルビがあっても、間の本文を読みにしない
        ("熊狩｜くまがり《に行く", "熊狩《くまがり》に行く"),
        ("熊狩｜くまがり《に行く。｜峠《とうげ》へ", "熊狩《くまがり》に行く。｜峠《とうげ》へ"),
        ("山《に行く。峠《とうげ》へ", "山に行く。峠《とうげ》へ"),
        # 付く字の後に、本文に無い「及」を足した形
        ("粗末｜及《そまつ》な箱", "粗末《そまつ》な箱"),
        # ｜ と《 の間が空なら、直前の漢字に付ける
        ("眉間｜《みけん》の皺", "眉間《みけん》の皺"),
        ("その孔｜《　》のあいた", "その孔のあいた"),
    ])
    def test_ルビの記法の崩れを直し_読みを本文に混ぜない(self, written: str, expected: str) -> None:
        text = pages_to_aozora([PageText((Block("body", written),))], "題")

        assert text.split("\n")[2] == expected

    @pytest.mark.parametrize("written", [
        "普｜及《きゅう》した",  # 「及」に正しい読みが付いている
        "言い｜及《およ》ぶ",
        "彼は≪かな≫と言った",  # 漢字に付かない二重の山括弧は、印刷された記号
        "本≪上巻≫を読む",
        "を｜もっ《…》て",  # 付く字が落ちている。読みを消すと本文が欠ける
        "首肯き《うなず》いた",
        "本｜峠《とうげ》",
    ])
    def test_崩れと言い切れない形は変えない(self, written: str) -> None:
        text = pages_to_aozora([PageText((Block("body", written),))], "題")

        assert text.split("\n")[2] == written

    @pytest.mark.parametrize(("last", "first", "joined"), [
        # 文の途中で終わっていれば、モデルが「続きでない」と答えてもつなぐ
        ("太郎は長い峠の道を朝から夕方まで休まずに歩いて、足の", "裏が痛くなった。", True),
        ("太郎は長い峠の道を朝から夕方まで休まずに歩いて来て｜峠《とうげ》", "に着いた。", True),
        ("太郎は長い峠の道を朝から夕方まで休まずに歩いて来た。", "次の朝になった。", False),
        ("太郎は長い峠の道を朝から夕方まで休まずに歩いて、", "「着いた。」", False),
        # 段落の途中でページが変わるなら、1行以上ある。短い行（扉の著者名など）はつながない
        ("架空太郎", "朝になった。", False),
    ])
    def test_モデルが続きでないと答えたページの頭(self, last: str, first: str, joined: bool) -> None:
        text = pages_to_aozora([
            PageText((Block("body", last),)), PageText((Block("body", first),), False),
        ], "題")

        assert text.split("\n")[2:] == ([last + first] if joined else [last, first])


class FakeModels:
    """google.genai の client.models の偽物。順に答えを返す。"""

    def __init__(self, answers: list[str | None]) -> None:
        self.answers = answers
        self.calls: list[dict] = []

    def generate_content(self, **kwargs: object) -> SimpleNamespace:
        self.calls.append(kwargs)
        return SimpleNamespace(
            text=self.answers[len(self.calls) - 1],
            candidates=[SimpleNamespace(finish_reason=SimpleNamespace(name="RECITATION"))],
        )


def _transcriber(*answers: str | None) -> tuple[PageTranscriber, FakeModels]:
    transcriber = PageTranscriber("gemini-3.5-flash-lite")
    models = FakeModels(list(answers))
    transcriber._client = SimpleNamespace(models=models)
    return transcriber, models


class TestPageTranscriber:
    def test_sends_the_page_image_and_reads_the_answer(self) -> None:
        transcriber, models = _transcriber(_answer(("body", "朝。")))

        page = transcriber.transcribe_page(Image.new("L", (28, 40), 255))

        assert page.blocks == (Block("body", "朝。"),)
        call = models.calls[0]
        assert call["model"] == "gemini-3.5-flash-lite"
        assert call["contents"][0].inline_data.data.startswith(b"\x89PNG")
        assert call["config"].temperature == 0

    def test_model_for_this_call_is_sent_to_vertex(self) -> None:
        transcriber, models = _transcriber(_answer(("body", "朝。")))

        transcriber.transcribe_page(Image.new("L", (28, 40), 255), model="gemini-3.8-flash")

        assert models.calls[0]["model"] == "gemini-3.8-flash"

    def test_transcribe_document_passes_the_model_to_every_page(self) -> None:
        fake = ShadeTranscriber({200: RIGHT_ANSWER, 60: LEFT_ANSWER})

        transcribe_document(load_page_images(_image_bytes(_spread()), "a.png"), "題", fake, model="gemini-3.8-flash")

        assert fake.models == ["gemini-3.8-flash", "gemini-3.8-flash"]

    def test_blocked_answer_tells_the_reason(self) -> None:
        transcriber, _ = _transcriber(None)

        with pytest.raises(TranscriptionError, match="RECITATION"):
            transcriber.transcribe_page(Image.new("L", (28, 40), 255))


class ShadeTranscriber:
    """画像の明るさで答えを決める偽物（並行に呼ばれても結果が決まる）。"""

    model_id = "fake"

    def __init__(self, answers: dict[int, str | None]) -> None:
        self.answers = answers
        self.models: list[str | None] = []

    def transcribe_page(self, image: Image.Image, model: str | None = None) -> PageText:
        self.models.append(model)
        shade = image.getpixel((image.width // 2, image.height // 2))
        nearest = min(self.answers, key=lambda key: abs(key - shade))
        return parse_page_text(self.answers[nearest])


RIGHT_ANSWER = _answer(("heading", "一"), ("body", "太郎は｜峠《とうげ》を"))
LEFT_ANSWER = _answer(("body", "越えた。"), ("body", "「着いた。」"), continues=True)


class TestTranscribeDocument:
    def test_spread_becomes_the_same_json_as_txt(self) -> None:
        images = load_page_images(_image_bytes(_spread()), "a.png")

        data = document_to_dict(transcribe_document(
            images, "架空の峠", ShadeTranscriber({200: RIGHT_ANSWER, 60: LEFT_ANSWER})
        ))

        assert data["title"] == "架空の峠"
        assert data["paragraph_count"] == 2
        assert data["chapters"][0]["title"] == "一"
        first, second = data["chapters"][0]["paragraphs"]
        assert first["text"] == "太郎は峠を越えた。"
        assert first["rubies"] == [{"base": "峠", "reading": "とうげ", "start": 3}]
        assert second["kind"] == "会話"

    def test_名簿の名前に似た字を寄せ_題名は変えない(self) -> None:
        images = load_page_images(_image_bytes(_spread()), "a.png")
        right = _answer(("body", "己之助は｜峠《とうげ》を"))

        data = document_to_dict(transcribe_document(
            images, "己之助の峠", ShadeTranscriber({200: right, 60: LEFT_ANSWER}),
            names=["巳之助"],
        ))

        assert data["title"] == "己之助の峠"
        assert data["chapters"][0]["paragraphs"][0]["text"] == "巳之助は峠を越えた。"

    @pytest.mark.parametrize(("blocks", "continues", "head", "tail_break"), [
        ((("body", "越えた。"),), True, "continues", False),
        ((("body", "朝。"),), False, "new", False),
        ((("heading", "二"), ("body", "朝。")), True, "new", False),
        ((("break", ""), ("body", "朝。"), ("break", "")), True, "break", True),
        ((), True, "new", False),  # 挿絵だけのページ
    ])
    def test_分けて呼んだ結果をつなぐための_頭と末尾の形を返す(
        self, blocks: tuple[tuple[str, str], ...], continues: bool, head: str, tail_break: bool
    ) -> None:
        answer = _answer(*blocks, continues=continues)

        data = document_to_dict(transcribe_document(
            [Image.new("L", (28, 40), 200)], "p002", ShadeTranscriber({200: answer})
        ))

        assert (data["part"]["head"], data["part"]["tail_break"]) == (head, tail_break)

    def test_似た字を含む並びの数を返す_後の呼び出しで名前を寄せるため(self) -> None:
        answer = _answer(("body", "｜巳之助《みのすけ》は来た。"), ("body", "巳之助が笑った。"))

        data = document_to_dict(transcribe_document(
            [Image.new("L", (28, 40), 200)], "p002", ShadeTranscriber({200: answer})
        ))

        assert data["part"]["name_counts"] == {"巳之助": 2}

    def test_error_tells_which_page_failed(self) -> None:
        images = load_page_images(_image_bytes(_spread()), "a.png")

        with pytest.raises(TranscriptionError, match="2 枚目"):
            transcribe_document(
                images, "題", ShadeTranscriber({200: RIGHT_ANSWER, 60: None})
            )
