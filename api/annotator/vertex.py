"""Vertex AI 経由の VLM クライアント。

Vertex AI を使うのは、入出力が Google の製品改善に使われないため
（AI Studio の無料枠は使われる）。研究室のカテゴリ定義や未公開の
研究データを送る用途ではこちらを選ぶ（docs/LICENSE_AUDIT.md §4-1）。

認証は ADC:
    gcloud auth application-default login

呼び先の GCP プロジェクトはコードに書かず、呼び出し時に解決する
（resolve_project）。Cloud Run ではデプロイスクリプトが VERTEX_PROJECT に
デプロイ先の PROJECT_ID を渡すため、デプロイ先と呼び先が一致する。
ADC のプロジェクト（gcloud の既定・quota project）には頼らない。既定を
切り替えたまま実行すると、別のプロジェクトで呼んで課金してしまうため。
"""

import os
from dataclasses import dataclass

# プロジェクトを解決するときに見る環境変数（先にあるものを優先）
PROJECT_ENV_VARS = ("VERTEX_PROJECT", "GOOGLE_CLOUD_PROJECT")

# 既定のリージョン。環境変数で上書きできる
DEFAULT_LOCATION = os.environ.get("VERTEX_LOCATION", "global")

# 既定モデル。環境変数 ANNOTATOR_MODEL または --model で切り替える
DEFAULT_MODEL = os.environ.get("ANNOTATOR_MODEL", "gemini-3.5-flash-lite")


@dataclass(frozen=True)
class ModelInfo:
    """モデルの識別子と単価（費用試算の表示に使う）。

    Attributes:
        model_id: Vertex AI に渡すモデル ID。
        input_usd_per_mtok: 入力100万トークンあたりの USD。
        output_usd_per_mtok: 出力100万トークンあたりの USD。
        note: 選定の目安。
        cached_input_usd_per_mtok: キャッシュ済み入力100万トークンあたりの USD。
            None は未確認（割り引かずに計算し、安く見積もらない）。
    """

    model_id: str
    input_usd_per_mtok: float
    output_usd_per_mtok: float
    note: str = ""
    cached_input_usd_per_mtok: float | None = None


# 価格は 2026-09-13 時点の公式ページ実測（docs/PHASE2_DESIGN.md §3.2）。
# 単価はモデルの追加・改定に追従して更新すること。
# gemini-3.5-flash-lite は 2026-12-24 に再確認し、キャッシュ済み入力の単価を足した
# （Global の Standard。https://cloud.google.com/vertex-ai/generative-ai/pricing ）
KNOWN_MODELS: dict[str, ModelInfo] = {
    "gemini-3.5-flash-lite": ModelInfo(
        "gemini-3.5-flash-lite", 0.30, 2.50, "最安。まずここから試す",
        cached_input_usd_per_mtok=0.03,
    ),
    "gemini-3.8-flash": ModelInfo(
        "gemini-3.8-flash", 0.75, 3.75, "中位。2027-01-01 に倍額へ改定予定"
    ),
    "gemini-3.5-flash": ModelInfo("gemini-3.5-flash", 1.50, 9.00, "中位"),
    "gemini-3.1-pro-preview": ModelInfo(
        "gemini-3.1-pro-preview", 2.00, 12.00, "高精度"
    ),
    "gemini-2.5-flash": ModelInfo("gemini-2.5-flash", 0.30, 2.50, "旧世代の安価版"),
    "gemini-2.5-pro": ModelInfo("gemini-2.5-pro", 1.25, 10.00, "旧世代の高精度版"),
}


def model_info(model_id: str) -> ModelInfo:
    """モデル情報を返す。未知のモデルでも単価不明として扱い、実行は妨げない。

    Args:
        model_id: モデル ID。

    Returns:
        ModelInfo。未登録なら単価0で返す（費用表示が0になるだけ）。
    """
    return KNOWN_MODELS.get(model_id, ModelInfo(model_id, 0.0, 0.0, "単価未登録"))


def estimate_cost_usd(
    model_id: str, input_tokens: int, output_tokens: int, cached_tokens: int = 0
) -> float:
    """トークン数から費用を試算する。

    Args:
        model_id: モデル ID。
        input_tokens: 入力トークン数。
        output_tokens: 出力トークン数。
        cached_tokens: 入力のうちキャッシュから読まれたトークン数（入力の内数）。

    Returns:
        USD での概算費用。
    """
    info = model_info(model_id)
    cached_price = info.cached_input_usd_per_mtok
    if cached_price is None:
        cached_price = info.input_usd_per_mtok
    cached = min(cached_tokens, input_tokens)
    return (
        (input_tokens - cached) / 1_000_000 * info.input_usd_per_mtok
        + cached / 1_000_000 * cached_price
        + output_tokens / 1_000_000 * info.output_usd_per_mtok
    )


class VertexProjectNotConfiguredError(RuntimeError):
    """Vertex AI の呼び先プロジェクトがどこからも得られなかったことを表す。"""


def resolve_project(project: str | None = None) -> str:
    """Vertex AI の呼び先 GCP プロジェクトを解決する。

    解決順: 明示の引数 → 環境変数 VERTEX_PROJECT → GOOGLE_CLOUD_PROJECT。
    空文字は未設定として扱う。ADC（google.auth.default）のプロジェクトは
    gcloud の既定に左右されるため使わない。

    Args:
        project: 明示されたプロジェクト ID（--project など）。

    Returns:
        プロジェクト ID。

    Raises:
        VertexProjectNotConfiguredError: どこからも得られなかったとき。
    """
    if project:
        return project
    for name in PROJECT_ENV_VARS:
        value = os.environ.get(name)
        if value:
            return value
    raise VertexProjectNotConfiguredError(
        "Vertex AI の呼び先 GCP プロジェクトが指定されていません。"
        "次のいずれかで指定してください:\n"
        "  - 環境変数 VERTEX_PROJECT=<プロジェクトID>（.env.example 参照）\n"
        "  - スクリプトの引数 --project <プロジェクトID>"
    )


def create_client(project: str | None = None, location: str | None = None):
    """Vertex AI のクライアントを作る。

    Args:
        project: GCP プロジェクト ID。省略時は resolve_project で解決する。
        location: リージョン。省略時は既定値。

    Returns:
        google.genai の Client。
    """
    from google import genai

    return genai.Client(
        vertexai=True,
        project=resolve_project(project),
        location=location or DEFAULT_LOCATION,
    )


def add_model_arguments(parser) -> None:
    """モデル選択の共通引数をパーサに足す。

    Args:
        parser: argparse.ArgumentParser。
    """
    choices = ", ".join(f"{k}（{v.note}）" for k, v in KNOWN_MODELS.items())
    parser.add_argument(
        "--model", default=DEFAULT_MODEL,
        help=f"使用するモデル。既定 {DEFAULT_MODEL}。登録済み: {choices}。"
             "未登録のモデル ID も指定可（費用表示のみ 0 になる）",
    )
    parser.add_argument(
        "--project", default=None,
        help="Vertex AI の呼び先 GCP プロジェクト。省略時は環境変数 VERTEX_PROJECT → "
             "GOOGLE_CLOUD_PROJECT の順で探し、無ければエラーにする",
    )
    parser.add_argument("--location", default=DEFAULT_LOCATION)
