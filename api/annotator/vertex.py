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
from dataclasses import dataclass, replace
from datetime import date

# プロジェクトを解決するときに見る環境変数（先にあるものを優先）
PROJECT_ENV_VARS = ("VERTEX_PROJECT", "GOOGLE_CLOUD_PROJECT")

# 既定のリージョン。環境変数で上書きできる
DEFAULT_LOCATION = os.environ.get("VERTEX_LOCATION", "global")

# 既定モデル。環境変数 ANNOTATOR_MODEL または --model で切り替える
DEFAULT_MODEL = os.environ.get("ANNOTATOR_MODEL", "gemini-3.5-flash-lite")


@dataclass(frozen=True)
class PriceChange:
    """決まっている単価の改定。

    Attributes:
        effective_from: 新しい単価が使われる最初の日。
        input_usd_per_mtok: 改定後の入力の単価。
        output_usd_per_mtok: 改定後の出力の単価。
        cached_input_usd_per_mtok: 改定後のキャッシュ済み入力の単価。
    """

    effective_from: date
    input_usd_per_mtok: float
    output_usd_per_mtok: float
    cached_input_usd_per_mtok: float | None = None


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
        checked_on: 単価を公式のページで確かめた日。
        source: 確かめたページ。
        changes: 決まっている改定（古い順）。
    """

    model_id: str
    input_usd_per_mtok: float
    output_usd_per_mtok: float
    note: str = ""
    cached_input_usd_per_mtok: float | None = None
    checked_on: str = ""
    source: str = ""
    changes: tuple[PriceChange, ...] = ()

    def on(self, day: date) -> "ModelInfo":
        """その日に使われる単価にした情報を返す。"""
        info = self
        for change in self.changes:
            if day >= change.effective_from:
                info = replace(
                    info,
                    input_usd_per_mtok=change.input_usd_per_mtok,
                    output_usd_per_mtok=change.output_usd_per_mtok,
                    cached_input_usd_per_mtok=change.cached_input_usd_per_mtok,
                )
        return info


PRICING_URL = "https://cloud.google.com/vertex-ai/generative-ai/pricing"
PRICES_CHECKED_ON = "2026-12-24"

# 単価は Standard・Global のエンドポイントの値（Global 以外のリージョンは約1割高い）。
# 2026-12-24 に料金ページと、モデルのバージョンのページ
# （https://cloud.google.com/vertex-ai/generative-ai/docs/learn/model-versions ）で確かめた。
# 単価はモデルの追加・改定に追従して更新すること。
#
# 外したもの:
#   gemini-2.5-flash・gemini-2.5-pro … 2026-10-20 に Vertex AI での提供が終わった
#     （後継は 3.8-flash / 3.5-flash-lite / 3.5-flash）
KNOWN_MODELS: dict[str, ModelInfo] = {
    "gemini-3.5-flash-lite": ModelInfo(
        "gemini-3.5-flash-lite", 0.30, 2.50, "最安。今の既定。2027-07-21 以降まで提供",
        cached_input_usd_per_mtok=0.03,
        checked_on=PRICES_CHECKED_ON, source=PRICING_URL,
    ),
    # 比べる候補（docs/model-prices-1226.md）。既定より入力 17%・出力 40% 安いが、精度は測っていない。
    # 提供は 2027-05-07 以降まで（既定より 2 か月半早い）。2026-12-26 に料金ページで確かめた（Global）
    "gemini-3.1-flash-lite": ModelInfo(
        "gemini-3.1-flash-lite", 0.25, 1.50, "比べる候補。2027-05-07 以降まで提供。精度は未測定",
        cached_input_usd_per_mtok=0.025,
        checked_on="2026-12-26", source=PRICING_URL,
    ),
    "gemini-3.8-flash": ModelInfo(
        "gemini-3.8-flash", 0.75, 3.75, "中位。2027-01-01 から倍額（導入価格の終わり）",
        cached_input_usd_per_mtok=0.075,
        checked_on=PRICES_CHECKED_ON, source=PRICING_URL,
        changes=(PriceChange(date(2027, 1, 1), 1.50, 7.50, 0.15),),
    ),
    "gemini-3.5-flash": ModelInfo(
        "gemini-3.5-flash", 1.50, 9.00, "中位",
        cached_input_usd_per_mtok=0.15,
        checked_on=PRICES_CHECKED_ON, source=PRICING_URL,
    ),
    "gemini-3.1-pro-preview": ModelInfo(
        "gemini-3.1-pro-preview", 2.00, 12.00,
        "高精度。プレビュー。入力が 20 万トークンを超えると単価が上がる",
        cached_input_usd_per_mtok=0.20,
        checked_on=PRICES_CHECKED_ON, source=PRICING_URL,
    ),
    "gemini-4-hydrogen": ModelInfo(
        "gemini-4-hydrogen", 1.50, 7.50,
        "2026-11 公開。安定版かは未確認。2027-01-12 からキャッシュの書き込みにも課金",
        cached_input_usd_per_mtok=0.075,
        checked_on=PRICES_CHECKED_ON, source=PRICING_URL,
    ),
    "gemini-helium": ModelInfo(
        "gemini-helium", 1.50, 7.50,
        "2026-12 公開。安定版かは未確認。2027-01-12 からキャッシュの書き込みにも課金",
        cached_input_usd_per_mtok=0.075,
        checked_on=PRICES_CHECKED_ON, source=PRICING_URL,
    ),
}


def model_info(model_id: str, on: date | None = None) -> ModelInfo:
    """モデル情報を返す。未知のモデルでも単価不明として扱い、実行は妨げない。

    Args:
        model_id: モデル ID。
        on: どの日の単価か。省略時は今日。

    Returns:
        ModelInfo。未登録なら単価0で返す（費用表示が0になるだけ）。
    """
    info = KNOWN_MODELS.get(model_id, ModelInfo(model_id, 0.0, 0.0, "単価未登録"))
    return info.on(on or date.today())


def estimate_cost_usd(
    model_id: str,
    input_tokens: int,
    output_tokens: int,
    cached_tokens: int = 0,
    on: date | None = None,
) -> float:
    """トークン数から費用を試算する。

    Args:
        model_id: モデル ID。
        input_tokens: 入力トークン数。
        output_tokens: 出力トークン数。
        cached_tokens: 入力のうちキャッシュから読まれたトークン数（入力の内数）。
        on: どの日の単価で計算するか。省略時は今日。

    Returns:
        USD での概算費用。
    """
    info = model_info(model_id, on)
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
