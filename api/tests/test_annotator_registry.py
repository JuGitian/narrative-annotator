"""アノテーター差し替え基盤のテスト。

将来、研究室データで学習したモデルへ差し替えられるよう、実装は名前で
選択する（docs/PHASE2_DESIGN.md §7）。呼び出し側はベンダーにも
実装にも依存しない。
"""

import pytest

from api.annotator.base import SceneAnnotation, SceneRequest
from api.annotator.registry import (
    UnknownAnnotatorError,
    available_annotators,
    register_annotator,
    resolve_annotator,
)


class FakeAnnotator:
    """テスト用の最小実装。契約を満たすことだけを示す。"""

    def __init__(self, model_id: str = "fake/v1") -> None:
        self._model_id = model_id

    @property
    def model_id(self) -> str:
        return self._model_id

    def annotate(self, requests):
        return [
            SceneAnnotation(
                scene="1",
                subject="斉藤",
                mid_category="葛藤",
                sub_category="迷い",
                object="",
                reason="テスト",
                confidence=0.9,
                model_id=self._model_id,
            )
            for _ in requests
        ]


@pytest.fixture(autouse=True)
def _register_fake():
    """各テストで使うフェイク実装を登録し、後片付けする。"""
    register_annotator("fake", lambda spec: FakeAnnotator(spec.model or "fake/v1"))
    yield


class TestResolveAnnotator:
    def test_resolves_registered_implementation(self) -> None:
        annotator = resolve_annotator("fake")
        assert annotator.model_id == "fake/v1"

    def test_spec_after_colon_selects_the_model(self) -> None:
        """"実装名:モデル名" の形式でモデルまで指定できる。"""
        annotator = resolve_annotator("fake:lab-clf-v3")
        assert annotator.model_id == "lab-clf-v3"

    def test_unknown_name_raises_with_available_options(self) -> None:
        with pytest.raises(UnknownAnnotatorError) as error:
            resolve_annotator("nonexistent")
        # 何が使えるか分からないと設定を直せないため、候補を示す
        assert "fake" in str(error.value)

    def test_empty_name_raises(self) -> None:
        with pytest.raises(UnknownAnnotatorError):
            resolve_annotator("")

    def test_available_annotators_lists_registered_names(self) -> None:
        assert "fake" in available_annotators()

    def test_resolved_annotator_satisfies_the_contract(self) -> None:
        """呼び出し側は実装を知らずに annotate できる。"""
        annotator = resolve_annotator("fake")
        results = annotator.annotate([
            SceneRequest(scene="1", page=3, panel_ids=["p003-aaaa"], image_png=b""),
            SceneRequest(scene="2", page=4, panel_ids=["p004-bbbb"], image_png=b""),
        ])
        assert len(results) == 2
        # どのモデルが付けた注釈かを必ず持ち帰る（研究の再現性のため）
        assert all(result.model_id == "fake/v1" for result in results)


class TestSceneAnnotation:
    def test_confidence_must_be_within_zero_to_one(self) -> None:
        with pytest.raises(ValueError):
            SceneAnnotation(
                scene="1", subject="A", mid_category="B", sub_category="C",
                object="", reason="", confidence=1.5, model_id="m",
            )

    def test_rejects_missing_model_id(self) -> None:
        """model_id 無しの注釈は再現性が失われるため許さない。"""
        with pytest.raises(ValueError):
            SceneAnnotation(
                scene="1", subject="A", mid_category="B", sub_category="C",
                object="", reason="", confidence=0.5, model_id="",
            )
