"""AI の出力（annotation.json）の間違い方を、正解なしで数える集計のテスト。

人手の正解が無くても測れることだけを数える。体系に合わない小カテゴリを
「体系の語に近い言い間違い」「中カテゴリ名をそのまま小カテゴリにした」
「体系に無い概念」に分け、どこを直せば効くかを示す。
架空のカテゴリ体系だけを使う。
"""

import json
import subprocess
import sys
from pathlib import Path

from api.annotator.taxonomy import Taxonomy
from api.eval.audit import audit_scenes, classify_invalid, format_audit

REPO_ROOT = Path(__file__).resolve().parents[2]

TAXONOMY = Taxonomy.from_dict({
    "version": "test-v1",
    "categories": [
        {"domain": "領域甲", "mid": "探査", "subs": ["地形調査", "資料調査", "探査"]},
        {"domain": "領域乙", "mid": "宣言", "subs": ["決意表明", "抱負の宣言"]},
        {"domain": "領域丙", "mid": "衝突", "subs": ["口論", "非難"]},
    ],
})


def scene(mid: str, sub: str, *, status: str = "OK", subject: str = "山田",
          obj: str = "", confidence: float = 0.9) -> dict:
    return {
        "mid_category": mid, "sub_category": sub, "category_status": status,
        "subject": subject, "object": obj, "confidence": confidence,
    }


class TestClassifyInvalid:
    def test_near_miss_of_a_sub_in_the_same_mid(self) -> None:
        assert classify_invalid("探査", "地形の調査", TAXONOMY) == "near_miss"

    def test_mid_name_used_as_sub(self) -> None:
        assert classify_invalid("宣言", "宣言", TAXONOMY) == "mid_as_sub"

    def test_concept_not_in_taxonomy(self) -> None:
        assert classify_invalid("探査", "回り道", TAXONOMY) == "unknown"

    def test_missing_value(self) -> None:
        assert classify_invalid("探査", "", TAXONOMY) == "missing"


class TestAuditScenes:
    def test_counts_status_and_invalid_kinds(self) -> None:
        scenes = [
            scene("探査", "地形調査"),
            scene("衝突", "口論", status="中カテゴリ補正"),
            scene("探査", "地形の調査", status="要確認", confidence=0.3),
            scene("宣言", "宣言", status="要確認", confidence=0.3),
            scene("探査", "回り道", status="要確認", confidence=0.3),
        ]
        report = audit_scenes(scenes, TAXONOMY)
        assert report.scenes == 5
        assert report.status == {"OK": 1, "中カテゴリ補正": 1, "要確認": 3}
        assert report.invalid_kinds == {"near_miss": 1, "mid_as_sub": 1, "unknown": 1}
        assert report.in_taxonomy_rate == 2 / 5
        assert report.low_confidence == 3

    def test_similar_correction_counts_as_in_taxonomy(self) -> None:
        # 類似補正は体系の語に直したあとなので、体系に合う側に数える
        report = audit_scenes(
            [scene("探査", "地形調査", status="類似補正"), scene("宣言", "宣言", status="要確認")],
            TAXONOMY,
        )
        assert report.in_taxonomy_rate == 1 / 2
        assert report.invalid_kinds == {"mid_as_sub": 1}

    def test_counts_unknown_subject_and_empty_object(self) -> None:
        scenes = [
            scene("探査", "地形調査", subject="不明"),
            scene("探査", "地形調査", subject="", obj="佐藤"),
            scene("探査", "地形調査", obj="佐藤"),
        ]
        report = audit_scenes(scenes, TAXONOMY)
        assert report.subject_unknown == 2
        assert report.object_empty == 1

    def test_status_may_be_enum_like(self) -> None:
        # annotate_chapter.py の JSON は文字列だが、メモリ上は Enum を持つ
        class Status:
            value = "OK"
        report = audit_scenes([scene("探査", "地形調査", status=Status())], TAXONOMY)
        assert report.status == {"OK": 1}

    def test_format_mentions_rates(self) -> None:
        report = audit_scenes(
            [scene("探査", "地形調査"), scene("宣言", "宣言", status="要確認")], TAXONOMY
        )
        text = format_audit(report)
        assert "体系に合う" in text and "50.0%" in text
        assert "中カテゴリ名をそのまま" in text


class TestCli:
    def test_reads_annotation_json(self, tmp_path: Path) -> None:
        taxonomy = tmp_path / "taxonomy.json"
        taxonomy.write_text(json.dumps({
            "version": "test-v1",
            "categories": [{"domain": "甲", "mid": "探査", "subs": ["地形調査"]}],
        }, ensure_ascii=False), encoding="utf-8")
        annotation = tmp_path / "annotation.json"
        annotation.write_text(json.dumps({
            "scenes": [scene("探査", "地形調査"), scene("探査", "地形の調査", status="要確認")],
        }, ensure_ascii=False), encoding="utf-8")

        result = subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "audit_annotation.py"),
             str(annotation), "--taxonomy", str(taxonomy)],
            capture_output=True, text=True, check=False,
        )
        assert result.returncode == 0, result.stderr
        assert "シーン: 2" in result.stdout
        assert "言い間違い" in result.stdout
