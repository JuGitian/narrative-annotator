"""小説の分析のモデル比較の指標（api/eval/text_compare.py）のテスト。

指標は docs/NOVEL_DESIGN.md §5 で結果を見る前に決めたもの。
"""

from api.annotator.repair import CategoryStatus
from api.eval.text_compare import (
    boundary_agreement,
    category_agreement,
    judge_rows,
    name_variants,
    scene_summaries,
    status_counts,
)


def row(pid, scene, mid="衝突", sub="口論", status=CategoryStatus.OK, title="一", number=1,
        subject="メロス", chars="メロス", summary="あらすじ"):
    return {"paragraph_id": pid, "number": number, "scene": scene, "mid_category": mid,
            "sub_category": sub, "category_status": status, "subject": subject,
            "scene_characters": chars, "summary": summary, "_title": title}


ROWS = [
    row("a", 1, number=1), row("b", 1, number=2),
    row("c", 2, mid="到来", sub="初出", status=CategoryStatus.NORMALIZED, number=3),
    row("d", 3, mid="謎", sub="謎", status=CategoryStatus.INVALID, number=4),
]


class TestSceneSummaries:
    def test_one_entry_per_scene_with_paragraph_range(self) -> None:
        scenes = scene_summaries(ROWS)

        assert [s["scene"] for s in scenes] == [1, 2, 3]
        assert (scenes[0]["first"], scenes[0]["last"], scenes[0]["paragraphs"]) == (1, 2, 2)

    def test_scene_numbers_restart_per_chapter(self) -> None:
        rows = [row("a", 1, title="一"), row("b", 1, title="二")]
        assert len(scene_summaries(rows)) == 2


class TestStatusCounts:
    def test_counts_scenes_not_paragraphs(self) -> None:
        assert status_counts(ROWS) == {"scenes": 3, "ok": 1, "repaired": 1, "invalid": 1}

    def test_counts_the_status_values_the_api_returns(self) -> None:
        """/annotate-text は状態を日本語（CategoryStatus の値）で返す。

        英語の語で数えていたため、12/25 の測定では「中カテゴリ補正」と「要確認」が
        どちらも 0 と表示された。
        """
        rows = [
            row("a", 1, status=CategoryStatus.OK),
            row("b", 2, status=CategoryStatus.NORMALIZED),
            row("c", 3, status=CategoryStatus.MID_CORRECTED),
            row("d", 4, status=CategoryStatus.SIMILAR),
            row("e", 5, status=CategoryStatus.INVALID),
        ]
        assert status_counts(rows) == {"scenes": 5, "ok": 1, "repaired": 3, "invalid": 1}


class TestNameVariants:
    def test_finds_names_contained_in_another(self) -> None:
        names = ["メロス", "メロス（主人公）", "王", "ディオニス", "王ディオニス"]
        assert name_variants(names) == sorted([
            ("メロス", "メロス（主人公）"), ("ディオニス", "王ディオニス"), ("王", "王ディオニス"),
        ])

    def test_no_variants(self) -> None:
        assert name_variants(["メロス", "セリヌンティウス"]) == []


class TestAgreement:
    def test_boundary_agreement_is_f1_of_scene_starts(self) -> None:
        # 区切り: ROWS は b→c と c→d、other は a→b と c→d
        other = [row("a", 1), row("b", 2), row("c", 2), row("d", 3)]
        result = boundary_agreement(ROWS, other)

        assert result == {"precision": 0.5, "recall": 0.5, "f1": 0.5}

    def test_boundary_agreement_with_no_boundaries(self) -> None:
        same = [row("a", 1), row("b", 1)]
        assert boundary_agreement(same, same)["f1"] == 1.0

    def test_category_agreement_per_paragraph(self) -> None:
        other = [row("a", 1), row("b", 1, sub="罵倒"), row("c", 2, mid="衝突"), row("d", 3)]
        result = category_agreement(ROWS, other)

        assert result == {"paragraphs": 4, "mid": 0.5, "mid_sub": 0.25}


class TestJudgeRows:
    def test_one_row_per_model_scene_with_blank_verdict(self) -> None:
        rows = judge_rows({"m1": ROWS[:2]}, {"a": "メロスは激怒した。"})

        assert rows == [{
            "モデル": "m1", "章": "一", "シーン": 1, "段落": "1〜2", "冒頭": "メロスは激怒した。",
            "中カテゴリ": "衝突", "小カテゴリ": "口論", "あらすじ": "あらすじ", "当たり": "",
        }]
