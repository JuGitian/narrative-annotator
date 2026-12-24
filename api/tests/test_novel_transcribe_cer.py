"""文字誤り率（CER）の計算（scripts/novel_cer.py）のテスト。"""

import random

import pytest

from scripts.novel_cer import character_error_rate, edit_distance, normalize, ruby_match


def _slow_distance(a: str, b: str) -> int:
    """教科書どおりの編集距離（照合用）。"""
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, start=1):
        previous, row[0] = row[0], i
        for j, y in enumerate(b, start=1):
            previous, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, previous + (x != y))
    return row[-1]


class TestEditDistance:
    @pytest.mark.parametrize(("a", "b", "expected"), [
        ("", "", 0), ("峠", "", 1), ("", "峠道", 2), ("太郎は走る", "太郎は走る", 0),
        ("太郎は走る", "次郎は走る", 1), ("太郎は走る", "太郎走る", 1),
        ("太郎は走る", "太郎はは走る", 1), ("kitten", "sitting", 3),
    ])
    def test_known_values(self, a: str, b: str, expected: int) -> None:
        assert edit_distance(a, b) == expected

    def test_agrees_with_the_textbook_algorithm(self) -> None:
        rng = random.Random(0)
        for _ in range(300):
            a = "".join(rng.choices("あいう", k=rng.randrange(12)))
            b = "".join(rng.choices("あいう", k=rng.randrange(12)))
            assert edit_distance(a, b) == _slow_distance(a, b), (a, b)


class TestNormalize:
    def test_whitespace_is_ignored(self) -> None:
        assert normalize("　太郎は\n走る ") == "太郎は走る"

    def test_marks_that_look_the_same_in_print_are_unified(self) -> None:
        assert normalize("—─～Ａ１！") == normalize("――〜A1!")

    def test_long_vowel_mark_and_kanji_variants_stay_distinct(self) -> None:
        assert normalize("ー") != normalize("―")
        assert normalize("髙") != normalize("高")


class TestCharacterErrorRate:
    def test_is_errors_over_reference_length(self) -> None:
        assert character_error_rate("太郎は 走る", "次郎は走る") == pytest.approx(1 / 5)

    def test_can_exceed_one(self) -> None:
        assert character_error_rate("峠", "とうげみち") == 5

    def test_empty_reference_is_an_error(self) -> None:
        with pytest.raises(ValueError):
            character_error_rate(" ", "峠")


class TestRubyMatch:
    def test_counts_pairs_with_multiplicity(self) -> None:
        truth = [("峠", "とうげ"), ("峠", "とうげ"), ("緋", "ひ")]
        found = [("峠", "とうげ"), ("緋", "あか")]

        assert ruby_match(truth, found) == (1, 3, 2)
