"""読み順推定のテスト。

日本の漫画の読み順（右上 → 左、上 → 下）を再帰カットで推定する。
Kovanen & Aizawa (ICIP 2015) の階層的手法に基づく簡易実装。
bbox は正規化 0〜1 の (x, y, w, h)。戻り値は読み順に並んだ元リストの
インデックス列。
"""

from api.order import estimate_reading_order

# よく使う矩形（4分割グリッド）
TOP_RIGHT = (0.5, 0.0, 0.5, 0.5)
TOP_LEFT = (0.0, 0.0, 0.5, 0.5)
BOTTOM_RIGHT = (0.5, 0.5, 0.5, 0.5)
BOTTOM_LEFT = (0.0, 0.5, 0.5, 0.5)


class TestEstimateReadingOrder:
    def test_empty(self) -> None:
        assert estimate_reading_order([]) == []

    def test_single_panel(self) -> None:
        assert estimate_reading_order([(0.1, 0.1, 0.8, 0.8)]) == [0]

    def test_2x2_grid_reads_rows_right_to_left(self) -> None:
        """2x2 グリッドは「上段右→上段左→下段右→下段左」。"""
        bboxes = [BOTTOM_LEFT, TOP_RIGHT, BOTTOM_RIGHT, TOP_LEFT]
        order = estimate_reading_order(bboxes)
        assert [bboxes[i] for i in order] == [
            TOP_RIGHT,
            TOP_LEFT,
            BOTTOM_RIGHT,
            BOTTOM_LEFT,
        ]

    def test_horizontal_strips_read_top_to_bottom(self) -> None:
        """段組み（横長コマの縦積み）は上から下へ。"""
        top = (0.0, 0.0, 1.0, 0.3)
        middle = (0.0, 0.35, 1.0, 0.3)
        bottom = (0.0, 0.7, 1.0, 0.3)
        bboxes = [middle, bottom, top]
        order = estimate_reading_order(bboxes)
        assert [bboxes[i] for i in order] == [top, middle, bottom]

    def test_full_height_columns_read_right_column_first(self) -> None:
        """ページを縦に貫く2列は、右列を上から下まで読み切ってから左列へ。"""
        right_top = (0.5, 0.0, 0.5, 0.5)
        right_bottom = (0.5, 0.5, 0.5, 0.5)
        left_full = (0.0, 0.0, 0.45, 1.0)  # 左列は1コマで全高
        bboxes = [left_full, right_bottom, right_top]
        order = estimate_reading_order(bboxes)
        assert [bboxes[i] for i in order] == [right_top, right_bottom, left_full]

    def test_irregular_row_heights(self) -> None:
        """段の高さが不揃いでも、段ごとに右→左で読む。"""
        row1 = (0.0, 0.0, 1.0, 0.25)
        row2_right = (0.55, 0.3, 0.45, 0.4)
        row2_left = (0.0, 0.3, 0.5, 0.4)
        row3 = (0.0, 0.75, 1.0, 0.25)
        bboxes = [row3, row2_left, row1, row2_right]
        order = estimate_reading_order(bboxes)
        assert [bboxes[i] for i in order] == [row1, row2_right, row2_left, row3]

    def test_overlapping_panels_fall_back_to_position_sort(self) -> None:
        """カットできない重なり合いは、上→下・右→左の位置ソートで確定する。"""
        upper_right = (0.4, 0.0, 0.6, 0.6)
        lower_left = (0.0, 0.3, 0.6, 0.7)  # 上のコマと重なる
        bboxes = [lower_left, upper_right]
        order = estimate_reading_order(bboxes)
        assert [bboxes[i] for i in order] == [upper_right, lower_left]

    def test_returns_permutation(self) -> None:
        """戻り値は入力インデックスの順列である。"""
        bboxes = [TOP_RIGHT, TOP_LEFT, BOTTOM_RIGHT, BOTTOM_LEFT]
        order = estimate_reading_order(bboxes)
        assert sorted(order) == [0, 1, 2, 3]
