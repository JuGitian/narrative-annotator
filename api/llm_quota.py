"""1日あたりの LLM 呼び出しの上限。

サービスは公開状態（allUsers）で、X-Api-Key だけで守っている。頒布用の
スプレッドシートを渡す相手にはキーを共有するため、キーが漏れると Vertex AI
（従量課金・無料枠なし）を上限なく呼ばれうる。1日の呼び出し回数に上限を
設けて、費用の上限を作る。

数はインスタンスごとにメモリで持つ（外部の保存先を使わず、費用を増やさない）。
Cloud Run の最大インスタンス数（deploy_cloud_run.sh の --max-instances）を掛けた
回数が、1日に呼ばれうる回数の上限になる。インスタンスが入れ替わると数え直す
ため厳密な上限ではないが、大量の呼び出しを抑えるには足りる。
"""

import os
import threading
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone

# 1話の分析は数十回の呼び出しで済む（4ページで1回）。1巻を通しても
# 100 回に届かないので、通常の使い方を妨げない値にする
DEFAULT_DAILY_LLM_CALL_LIMIT = 500

LIMIT_ENV_VAR = "LLM_DAILY_CALL_LIMIT"

# 利用者は日本にいるので、日本時間の0時で数え直す
JST = timezone(timedelta(hours=9))


class LlmQuotaExceededError(RuntimeError):
    """その日の上限に達した。"""


def _now_in_japan() -> datetime:
    """日本時間の現在時刻を返す。"""
    return datetime.now(JST)


class DailyCallLimiter:
    """1日（日本時間）あたりの呼び出し回数を数え、上限を超えたら断る。

    FastAPI の同期のエンドポイントはスレッドプールで並行に動くので、
    数える処理はロックで守る。

    Attributes:
        limit: 1日の上限。0 なら上限なし。
    """

    def __init__(
        self, limit: int, clock: Callable[[], datetime] = _now_in_japan
    ) -> None:
        """上限と時計を受け取る。

        Args:
            limit: 1日の上限。0 なら上限なし。
            clock: 現在時刻を返す関数（テストで差し替える）。
        """
        self.limit = limit
        self._clock = clock
        self._lock = threading.Lock()
        self._day: date | None = None
        self._count = 0

    def consume(self) -> None:
        """1回分を数える。

        Raises:
            LlmQuotaExceededError: その日の上限に達しているとき。
        """
        if self.limit == 0:
            return
        with self._lock:
            today = self._clock().astimezone(JST).date()
            if today != self._day:
                self._day = today
                self._count = 0
            if self._count >= self.limit:
                raise LlmQuotaExceededError(
                    f"本日の AI 呼び出しの上限（{self.limit} 回）に達しました。"
                    "日本時間の0時に戻ります。"
                    f"上限は Cloud Run の環境変数 {LIMIT_ENV_VAR} で変えられます"
                    "（0 で上限なし）"
                )
            self._count += 1


def limit_from_env() -> int:
    """環境変数から上限を読む。

    未設定・数でない・負の値なら既定値に倒す（設定の誤りで上限が外れないように）。

    Returns:
        1日の上限。0 なら上限なし。
    """
    raw = os.environ.get(LIMIT_ENV_VAR, "").strip()
    if not raw.isdigit():
        return DEFAULT_DAILY_LLM_CALL_LIMIT
    return int(raw)
