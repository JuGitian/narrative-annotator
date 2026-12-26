"""縦書きのページ画像の行の間隔から、空行（シーンの区切りの候補）を見つける。

文字起こしのモデルは空行を返さない（docs/novel-quality-1225.md）ので、画像から補う。
行の並びがはっきり読めるページだけを扱い、迷うときは「空行なし」とする
（誤って区切るより、落とす方が直しやすい）。AI は呼ばない。
"""

from collections.abc import Sequence
from dataclasses import dataclass
from itertools import accumulate
from statistics import median, multimode

from PIL import Image, ImageChops, ImageFilter

# これより暗い画素を字とみなす
_INK = 128
# 行の間隔を決めるのに要る行数
_MIN_LINES = 5
# 本文の行の幅に対する割合。これより細いまとまりは、ルビか、細い字だけの行
_NARROW = 0.6
# 細いまとまりが行の左端からこの割合（行の幅に対する）より近ければ、その行のルビか字の一部とみなす。
# ルビは1字半の幅に収まり、次の行はその先から始まる
_RUBY_REACH = 1.6
# 行の幅のこの倍を超えるまとまりは、挿絵か、傾きでつながった行。そのページは扱わない
_TOO_WIDE = 1.9
# 行の幅が行の間隔のこの割合を超えたら、傾きで隣の行とつながりかけている。そのページは扱わない
# （きれいな組版は 0.5 前後。傾き 1° のスキャンでは行がつながり、1 を超えた）
_MAX_WIDTH_TO_PITCH = 0.8
# 行の間隔が、普段の間隔の整数倍からこの割合よりずれたら、汚れ・影・読み違いの列がある。そのページは扱わない
_GAP_TOLERANCE = 0.15
# 紙の明るさ（縦と横の帯ごとの、明るい方から 5% の画素の値）がこれより暗い所があれば、
# 影やむらを字と見分けられない。そのページは扱わない
_MIN_PAPER = 192
_PAPER_STRIPS = 16
_PAPER_QUANTILE = 0.95
# 紙のむらをならすときの、紙の明るさの見積もり（縮めた画像の明るい所を広げてぼかす）。
# 縮めた後の紙の明るさがこれより暗い所があれば、字と見分けられないので扱わない
_PAPER_REDUCE = 8
_PAPER_SPREAD = 7
_PAPER_BLUR = 3
_DARKEST_PAPER = 96
# 傾きを直す範囲と刻み（度）。これより傾いたページは、直しても行がそろわないので扱わない
_MAX_SKEW = 3.0
_SKEW_STEP = 0.25
_SKEW_FINE_STEP = 0.05
# これより小さい傾きは直さない（きれいな組版を回して画をぼかさない）
_MIN_SKEW = 0.2
_SKEW_REDUCE = 4
# 行の間隔が普段のこの倍を超えたら空行
_BLANK_GAP = 1.6
# 余白を比べるときの、許すずれ（行の間隔に対する割合）。行が足りないことは行数で確かめてあり、
# 余白は最初と最後のどちらが空いているかを決めるだけに使う。0.5 に近いと、どちらとも言えない
_MARGIN_TOLERANCE = 0.45
# 柱・ページ番号とみなす、本文から離れた帯の高さと、本文との間（ページの高さに対する割合）
_FOLIO_HEIGHT = 0.04
_FOLIO_DISTANCE = 0.012
# 段落の境目との字数のずれ。この字数か、この割合まで許す
_MIN_TOLERANCE_CHARS = 3
_TOLERANCE_RATIO = 0.04
# 次に近い境目とは、これだけ差がなければ決めない（字数）
_MIN_LEAD_CHARS = 5


@dataclass(frozen=True)
class TextLine:
    """縦書きの1行。

    Attributes:
        left: 左端 px（ルビは右に付くので、左端は本文の字の位置になる）。
        extent: 最初の字の上端から最後の字の下端までの長さ px。
    """

    left: int
    extent: int


@dataclass(frozen=True)
class PageLines:
    """1ページの行。

    Attributes:
        lines: 読む順（右から左）の行。
        pitch: 普段の行の間隔 px。
        char_size: 本文の1字の大きさ px（行の幅から）。
        right_margin: 最初の行の右の余白 px。
        left_margin: 最後の行の左の余白 px。
    """

    lines: tuple[TextLine, ...]
    pitch: float
    char_size: float
    right_margin: float
    left_margin: float

    @property
    def slots(self) -> int:
        """最初の行から最後の行までの、空行も含めた行数。"""
        return round((self.lines[0].left - self.lines[-1].left) / self.pitch) + 1


def read_lines(image: Image.Image) -> PageLines | None:
    """縦書きのページ画像から行を読む。

    Args:
        image: グレースケールのページ画像。

    Returns:
        行の並び。横書き・挿絵・行の少ないページなど、はっきり読めなければ None。
    """
    gray = _flatten_paper(image.convert("L"))
    if gray is None:
        return None
    gray = _straighten(gray)
    if not _paper_is_even(gray):
        return None
    ink = gray.point([255] * _INK + [0] * (256 - _INK))
    body = _without_folio(ink)
    box = body.getbbox()
    if box is None:
        return None
    columns, rows = body.crop(box).getprojection()
    # 縦書きは行の間（縦の筋）が、横書きは横の筋が白くあく
    if columns.count(0) / len(columns) <= rows.count(0) / len(rows):
        return None

    runs = [(start + box[0], end + box[0]) for start, end in _runs(columns)]
    widest = max(end - start for start, end in runs)
    width = median(end - start for start, end in runs if end - start >= widest * _NARROW)
    if widest > width * _TOO_WIDE:
        return None

    starts: list[tuple[int, int]] = []
    for start, end in runs:
        is_part = (
            bool(starts) and end - start < width * _NARROW
            and start - starts[-1][0] < width * _RUBY_REACH
        )
        if not is_part:
            starts.append((start, end))
    if len(starts) < _MIN_LINES:
        return None

    pitch = median(b[0] - a[0] for a, b in zip(starts, starts[1:]))
    if width > pitch * _MAX_WIDTH_TO_PITCH or not _gaps_are_regular(starts, pitch):
        return None
    lines = []
    for start, end in reversed(starts):
        top, bottom = _vertical_range(body, start, end)
        lines.append(TextLine(start, bottom - top))
    return PageLines(
        tuple(lines), pitch, width,
        right_margin=image.width - lines[0].left - width, left_margin=lines[-1].left,
    )


def _flatten_paper(gray: Image.Image) -> Image.Image | None:
    """紙のむら（片側の暗さ・のどの影）をならす。紙が暗すぎて字と見分けられなければ None。

    紙の明るさを、縮めた画像の明るい所を広げてぼかして見積もり、各画素をその明るさで割る。
    割り算は、縮めた画像で倍率 _DARKEST_PAPER / 紙 を作って広げ、掛け算と表引きで行う
    （浮動小数の割り算より 2 倍あまり速い。値の差は 3 段階以内）。
    """
    small = gray.reduce(_PAPER_REDUCE) if min(gray.size) >= _PAPER_REDUCE * _PAPER_SPREAD else gray
    paper = small.filter(ImageFilter.MaxFilter(_PAPER_SPREAD)).filter(
        ImageFilter.GaussianBlur(_PAPER_BLUR))
    if paper.getextrema()[0] < _DARKEST_PAPER:
        return None
    # 紙は _DARKEST_PAPER 以上なので、倍率 × 255 は 0〜255 に収まる
    scale = paper.point([min(255, round(_DARKEST_PAPER * 255 / max(v, 1))) for v in range(256)])
    scaled = ImageChops.multiply(gray, scale.resize(gray.size, Image.Resampling.BILINEAR))
    return scaled.point([min(255, round(v * 255 / _DARKEST_PAPER)) for v in range(256)])


def _straighten(gray: Image.Image) -> Image.Image:
    """傾きを直す。行の間の白い縦の筋がいちばん多くなる角度に回す。"""
    small = gray.reduce(_SKEW_REDUCE).point([255] * _INK + [0] * (256 - _INK))

    def gaps(angle: float) -> int:
        columns = small.rotate(angle, resample=Image.Resampling.NEAREST, fillcolor=0).getprojection()[0]
        return columns.count(0)

    def best(center: float, step: float, count: int) -> float:
        # 同じ多さなら、回す角度の小さい方を選ぶ
        return max(
            (center + step * index for index in range(-count, count + 1)),
            key=lambda angle: (gaps(angle), -abs(angle)),
        )

    coarse = round(_MAX_SKEW / _SKEW_STEP)
    angle = best(0.0, _SKEW_STEP, coarse)
    angle = best(angle, _SKEW_FINE_STEP, round(_SKEW_STEP / _SKEW_FINE_STEP))
    if abs(angle) < _MIN_SKEW:
        return gray
    return gray.rotate(angle, resample=Image.Resampling.BICUBIC, fillcolor=255)


def _paper_is_even(gray: Image.Image) -> bool:
    """紙がどこも明るいか。縦と横の帯ごとに、明るい方から 5% の画素の値を紙の明るさとみなす。"""
    for vertical in (True, False):
        length = gray.width if vertical else gray.height
        step = max(1, length // _PAPER_STRIPS)
        for start in range(0, length - step + 1, step):
            box = (start, 0, start + step, gray.height) if vertical else (0, start, gray.width, start + step)
            if _quantile(gray.crop(box).histogram(), _PAPER_QUANTILE) < _MIN_PAPER:
                return False
    return True


def _quantile(histogram: Sequence[int], ratio: float) -> int:
    """明るさの度数から、暗い方から ratio の割合の所の値。"""
    limit = sum(histogram) * ratio
    count = 0
    for value, number in enumerate(histogram):
        count += number
        if count >= limit:
            return value
    return len(histogram) - 1


def _gaps_are_regular(starts: Sequence[tuple[int, int]], pitch: float) -> bool:
    """どの行の間隔も、普段の間隔のほぼ整数倍（空行の分）か。"""
    for a, b in zip(starts, starts[1:]):
        ratio = (b[0] - a[0]) / pitch
        if round(ratio) < 1 or abs(ratio - round(ratio)) > _GAP_TOLERANCE:
            return False
    return True


def _runs(projection: Sequence[int]) -> list[tuple[int, int]]:
    """字のある所が続く範囲（開始, 終了）を並べる。"""
    runs = []
    start: int | None = None
    for position, value in enumerate([*projection, 0]):
        if value and start is None:
            start = position
        elif not value and start is not None:
            runs.append((start, position))
            start = None
    return runs


def _vertical_range(ink: Image.Image, left: int, right: int) -> tuple[int, int]:
    """縦の帯の中で、字のある上端と下端。"""
    box = ink.crop((left, 0, right, ink.height)).getbbox()
    return (box[1], box[3]) if box else (0, 0)


def _without_folio(ink: Image.Image) -> Image.Image:
    """本文の上下に離れてある柱・ページ番号を消す。残すと、行の間が埋まって見える。"""
    distance = ink.height * _FOLIO_DISTANCE
    bands: list[tuple[int, int]] = []
    for start, end in _runs(ink.getprojection()[1]):
        if bands and start - bands[-1][1] <= distance:
            bands[-1] = (bands[-1][0], end)
        else:
            bands.append((start, end))
    limit = ink.height * _FOLIO_HEIGHT
    while len(bands) > 1 and bands[0][1] - bands[0][0] < limit:
        bands.pop(0)
    while len(bands) > 1 and bands[-1][1] - bands[-1][0] < limit:
        bands.pop()
    if not bands:
        return ink
    top, bottom = bands[0][0], bands[-1][1]
    body = Image.new("L", ink.size, 0)
    body.paste(ink.crop((0, top, ink.width, bottom)), (0, top))
    return body


def find_blank_lines(images: Sequence[Image.Image]) -> list[tuple[int, ...]]:
    """ページごとに、空行の位置を見つける。

    ページの最初と最後の空行は余白と見分けにくいので、一緒に渡したほかのページの
    行数と余白に比べて、ちょうど空行の分だけ足りないときに限る。

    Args:
        images: 読む順のページ画像（見開きは右・左に分けたもの）。

    Returns:
        ページごとの、空行の前にある行の数（0 ならページの最初が空行）。
    """
    return locate_blanks([read_lines(image) for image in images])


def locate_blanks(pages: Sequence[PageLines | None]) -> list[tuple[int, ...]]:
    """読んだ行から空行の位置を見つける（find_blank_lines の本体）。

    Args:
        pages: 読む順の、ページの行。読めないページは None。

    Returns:
        ページごとの、空行の前にある行の数。
    """
    found = []
    for number, page in enumerate(pages):
        if page is None:
            found.append(())
            continue
        first, last = _edge_blanks(number, pages)
        found.append((
            *([0] if first else []),
            *(
                index for index, (a, b) in enumerate(zip(page.lines, page.lines[1:]), start=1)
                if a.left - b.left > page.pitch * _BLANK_GAP
            ),
            *([len(page.lines)] if last else []),
        ))
    return found


def _edge_blanks(number: int, pages: Sequence[PageLines | None]) -> tuple[bool, bool]:
    """ページの（最初, 最後）が空行か。

    見開きの右と左では、外側（小口）と内側（のど）の余白が左右逆になるので、
    順番が偶数か奇数かで向きをそろえて比べる。
    """
    page = pages[number]
    assert page is not None
    others = [
        (index, other) for index, other in enumerate(pages)
        if index != number and other is not None
        and abs(other.pitch - page.pitch) <= page.pitch * 0.05
    ]
    if not others:
        return False, False
    full = max(multimode(other.slots for _, other in others))
    shortage = full - page.slots
    if shortage not in (1, 2):
        return False, False

    # 行がそろったページだけを、余白の基準にする
    margins = [
        (other.right_margin, other.left_margin) if (index - number) % 2 == 0
        else (other.left_margin, other.right_margin)
        for index, other in others if other.slots == full
    ]
    blanks = []
    for margin, usual in (
        (page.right_margin, median(right for right, _ in margins)),
        (page.left_margin, median(left for _, left in margins)),
    ):
        extra = (margin - usual) / page.pitch
        if round(extra) not in (0, 1) or abs(extra - round(extra)) > _MARGIN_TOLERANCE:
            return False, False
        blanks.append(round(extra) == 1)
    if sum(blanks) != shortage:
        return False, False
    return blanks[0], blanks[1]


def boundary_after(extents: Sequence[float], before: int, lengths: Sequence[int]) -> int | None:
    """空行が、何番目のまとまりの後に当たるかを、字数から割り出す。

    文字起こしの答えには位置が無いので、空行より前の行の長さの割合を字数に直し、
    いちばん近いまとまりの境目を選ぶ。

    Args:
        extents: ページの行の長さ（読む順）。
        before: 空行の前にある行の数。
        lengths: 起こしたまとまりごとの字数。

    Returns:
        空行の前にあるまとまりの数。近い境目が無い、または1つに決まらなければ None。
    """
    total = sum(lengths)
    if not total or not sum(extents):
        return None
    target = total * sum(extents[:before]) / sum(extents)
    distances = sorted(
        (abs(end - target), index)
        for index, end in enumerate(accumulate(lengths[:-1]), start=1)
    )
    tolerance = max(_MIN_TOLERANCE_CHARS, _TOLERANCE_RATIO * min(target, total - target))
    if not distances or distances[0][0] > tolerance:
        return None
    if len(distances) > 1 and distances[1][0] - distances[0][0] < _MIN_LEAD_CHARS:
        return None
    return distances[0][1]
