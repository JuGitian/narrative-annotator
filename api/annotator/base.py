"""アノテーターの契約（ベンダー中立）。

呼び出し側はこのモジュールの型だけに依存し、実装（汎用 LLM か、研究室
データで学習したモデルか）を知らない。差し替えの設計意図は
docs/PHASE2_DESIGN.md §7 を参照。

知覚（画像を見て何が起きているか記述する）と分類（物語構造カテゴリを
当てる）を分けているのは、研究室の蓄積データがテキスト形式である想定の
ため。分類器だけを差し替えられると、画像付き学習データを新たに作らずに
自前モデルへ移行できる。
"""

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable


@dataclass(frozen=True)
class SceneRequest:
    """1シーン分のアノテーション依頼。

    Attributes:
        scene: シーン番号（シートの `シーン` 列の値）。
        page: 対象シーンが載っているページ番号。
        panel_ids: 対象コマの panel_id（読み順）。
        image_png: コマ枠と読み順番号を焼き込んだページ画像（PNG）。
        context: 直前のシーンの確定済みアノテーション（前後関係の判断に使う）。
    """

    scene: str
    page: int
    panel_ids: Sequence[str]
    image_png: bytes
    context: Sequence["SceneAnnotation"] = field(default_factory=tuple)


@dataclass(frozen=True)
class SceneDescription:
    """知覚の結果（中間表現）。

    「誰が」「誰に」「何をしたか」を分類の前段として書き出したもの。
    分類器はこれだけを入力に取るため、研究室のテキスト形式の蓄積データで
    学習できる。具体的な項目は研究室のデータ形式に合わせて確定する。
    """

    scene: str
    summary: str
    actor: str
    target: str
    action: str


@dataclass(frozen=True)
class SceneAnnotation:
    """アノテーションの結果。シートの1シーン分に対応する。

    Attributes:
        scene: シーン番号。
        subject: 主語（動作主体）。
        mid_category: 物語構造の中カテゴリ。
        sub_category: 物語構造の小カテゴリ。
        object: 目的語（動作客体）。空文字を許す。
        reason: 判断根拠。人間が `備考` を書くときの材料にする。
        confidence: 確信度 0〜1。低いものを人手確認に回す。
        model_id: 付けたモデルの識別子。研究の再現性のため必須。
    """

    scene: str
    subject: str
    mid_category: str
    sub_category: str
    object: str
    reason: str
    confidence: float
    model_id: str

    def __post_init__(self) -> None:
        if not 0.0 <= self.confidence <= 1.0:
            raise ValueError(f"confidence must be within 0-1: {self.confidence}")
        if not self.model_id:
            raise ValueError("model_id is required for reproducibility")


@runtime_checkable
class SceneAnnotator(Protocol):
    """シーンにアノテーションを付ける実装の契約。

    実装例（docs/PHASE2_DESIGN.md §7.2）:
    - LlmSceneAnnotator: 知覚も分類も汎用 LLM（現在）
    - HybridSceneAnnotator: 知覚は汎用 VLM、分類は研究室モデル
    - LabSceneAnnotator: 知覚も分類も自前
    - RoutingSceneAnnotator: 安いモデルで通し、低確信だけ上位に回す
    """

    @property
    def model_id(self) -> str:
        """付けた注釈に記録するモデル識別子。"""
        ...

    def annotate(self, requests: Sequence[SceneRequest]) -> list[SceneAnnotation]:
        """シーン群にアノテーションを付ける。

        Args:
            requests: シーン単位の依頼。

        Returns:
            requests と同じ順・同じ長さの結果。
        """
        ...


@runtime_checkable
class ScenePerceiver(Protocol):
    """画像からシーンの構造化記述を作る（知覚）。"""

    def perceive(self, requests: Sequence[SceneRequest]) -> list[SceneDescription]:
        ...


@runtime_checkable
class StructureClassifier(Protocol):
    """記述から物語構造カテゴリを当てる（分類）。

    研究室データで学習したモデルはここを差し替える。
    """

    @property
    def model_id(self) -> str:
        ...

    def classify(
        self, descriptions: Sequence[SceneDescription]
    ) -> list[SceneAnnotation]:
        ...
