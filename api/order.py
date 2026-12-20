"""漫画の読み順推定。

Kovanen & Aizawa, "A layered method for determining manga text bubble
reading order" (ICIP 2015) の階層的カットに基づく簡易実装。
日本の漫画の読み順（段は上から下、段内は右から左）を再帰的な
軸平行カットで決める。

引用:
  Kovanen & Aizawa, ICIP 2015, doi:10.1109/ICIP.2015.7351614
"""

from collections.abc import Sequence

# bbox は正規化 0〜1 の (x, y, w, h)
Bbox = tuple[float, float, float, float]


def estimate_reading_order(bboxes: Sequence[Bbox]) -> list[int]:
    """コマの読み順を推定する。

    横方向のカット（段の分離）を優先し、カットできなければ縦方向
    （列の分離。右列が先）を試す。どちらもカットできない場合は
    上→下・右→左の位置ソートで確定する。

    Args:
        bboxes: 正規化 0〜1 の (x, y, w, h) の列。

    Returns:
        読み順に並んだ、入力リストへのインデックス列。
    """
    return _order_recursive(list(range(len(bboxes))), list(bboxes))


def _order_recursive(indices: list[int], bboxes: list[Bbox]) -> list[int]:
    """インデックス集合を読み順に並べる再帰本体。

    Args:
        indices: 並べる対象の元リストへのインデックス。
        bboxes: 全 bbox（indices はこのリストを指す）。

    Returns:
        読み順に並んだインデックス列。
    """
    if len(indices) <= 1:
        return list(indices)

    # 段（横カット）を優先。上の段から読む
    row_groups = _split_along_axis(indices, bboxes, axis="y")
    if len(row_groups) > 1:
        result: list[int] = []
        for group in row_groups:  # y の昇順（上から下）
            result.extend(_order_recursive(group, bboxes))
        return result

    # 列（縦カット）。右の列から読む
    column_groups = _split_along_axis(indices, bboxes, axis="x")
    if len(column_groups) > 1:
        result = []
        for group in reversed(column_groups):  # x の降順（右から左）
            result.extend(_order_recursive(group, bboxes))
        return result

    # カット不能（重なり合い）: 上→下・右→左の位置ソートで確定
    return sorted(
        indices,
        key=lambda i: (bboxes[i][1], -(bboxes[i][0] + bboxes[i][2])),
    )


def _split_along_axis(
    indices: list[int], bboxes: list[Bbox], axis: str
) -> list[list[int]]:
    """指定軸に沿って、区間が重ならない連結成分に分割する。

    コマの区間（y なら [y, y+h]）が互いに重なるものを同じグループに
    まとめる。グループは軸の昇順で返す。

    Args:
        indices: 分割対象のインデックス。
        bboxes: 全 bbox。
        axis: "y"（段の分離）または "x"（列の分離）。

    Returns:
        軸の昇順に並んだインデックスのグループ。分割できなければ1要素。
    """
    component = 1 if axis == "y" else 0
    size = 3 if axis == "y" else 2

    # 区間の開始位置でソートし、重なりが続く限り同じグループへ
    sorted_indices = sorted(indices, key=lambda i: bboxes[i][component])
    groups: list[list[int]] = []
    group_end = -1.0
    for i in sorted_indices:
        start = bboxes[i][component]
        end = start + bboxes[i][size]
        if not groups or start >= group_end:
            groups.append([i])
        else:
            groups[-1].append(i)
        group_end = max(group_end, end)
    return groups
