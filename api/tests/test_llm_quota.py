"""1日あたりの LLM 呼び出しの上限のテスト。

サービスは公開状態で、X-Api-Key だけで守っている。頒布用のスプレッドシートを
渡す相手にはキーを共有するため、キーが漏れると Vertex AI（従量課金）を
上限なく呼ばれうる。1日の呼び出し回数に上限を設け、費用の上限を作る。
"""

from collections.abc import Iterator
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from api.llm_quota import (
    DEFAULT_DAILY_LLM_CALL_LIMIT,
    DailyCallLimiter,
    LlmQuotaExceededError,
    limit_from_env,
)
from api.main import (
    app,
    get_annotator,
    get_drive_downloader,
    get_llm_limiter,
    get_structure_reader,
)
from api.tests.test_annotate_api import FakeAnnotator
from api.tests.test_annotate_api import _make_pdf
from api.tests.test_annotate_api import _payload as annotate_payload
from api.tests.test_structure_api import FakeStructureReader

TEST_API_KEY = "test-key-quota"
JST = timezone(timedelta(hours=9))


class FakeClock:
    """時刻を進められる時計。"""

    def __init__(self, now: datetime) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now


class TestDailyCallLimiter:
    def test_allows_up_to_the_limit_then_refuses(self) -> None:
        limiter = DailyCallLimiter(limit=3, clock=FakeClock(datetime(2026, 12, 15, 10, tzinfo=JST)))

        for _ in range(3):
            limiter.consume()
        with pytest.raises(LlmQuotaExceededError):
            limiter.consume()

    def test_resets_at_midnight_in_japan(self) -> None:
        """日本時間の0時で数え直す（UTC の0時ではない）。"""
        clock = FakeClock(datetime(2026, 12, 15, 23, 59, tzinfo=JST))
        limiter = DailyCallLimiter(limit=1, clock=clock)
        limiter.consume()

        # UTC では日付が変わっても、日本時間ではまだ同じ日
        clock.now = datetime(2026, 12, 15, 23, 59, 30, tzinfo=JST)
        with pytest.raises(LlmQuotaExceededError):
            limiter.consume()

        clock.now = datetime(2026, 12, 16, 0, 0, tzinfo=JST)
        limiter.consume()

    def test_zero_means_unlimited(self) -> None:
        limiter = DailyCallLimiter(limit=0, clock=FakeClock(datetime(2026, 12, 15, tzinfo=JST)))

        for _ in range(10_000):
            limiter.consume()

    def test_error_tells_the_limit_and_how_to_change_it(self) -> None:
        limiter = DailyCallLimiter(limit=1, clock=FakeClock(datetime(2026, 12, 15, tzinfo=JST)))
        limiter.consume()

        with pytest.raises(LlmQuotaExceededError) as error:
            limiter.consume()
        assert "1 回" in str(error.value)
        assert "LLM_DAILY_CALL_LIMIT" in str(error.value)


class TestLimitFromEnv:
    def test_default_when_unset(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.delenv("LLM_DAILY_CALL_LIMIT", raising=False)
        assert limit_from_env() == DEFAULT_DAILY_LLM_CALL_LIMIT

    def test_reads_the_value(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("LLM_DAILY_CALL_LIMIT", "40")
        assert limit_from_env() == 40

    def test_zero_disables(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("LLM_DAILY_CALL_LIMIT", "0")
        assert limit_from_env() == 0

    @pytest.mark.parametrize("raw", ["", "abc", "-5", "1.5"])
    def test_invalid_falls_back_to_default(
        self, monkeypatch: pytest.MonkeyPatch, raw: str
    ) -> None:
        """設定の誤りで上限が外れないよう、既定値に倒す。"""
        monkeypatch.setenv("LLM_DAILY_CALL_LIMIT", raw)
        assert limit_from_env() == DEFAULT_DAILY_LLM_CALL_LIMIT


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    """上限 2 回の API。LLM と Drive はスタブ。"""
    monkeypatch.setenv("API_KEY", TEST_API_KEY)
    limiter = DailyCallLimiter(limit=2, clock=FakeClock(datetime(2026, 12, 15, tzinfo=JST)))
    app.dependency_overrides[get_llm_limiter] = lambda: limiter
    app.dependency_overrides[get_annotator] = lambda: FakeAnnotator()
    app.dependency_overrides[get_structure_reader] = lambda: FakeStructureReader()
    app.dependency_overrides[get_drive_downloader] = lambda: (lambda file_id: _make_pdf(5))
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


HEADERS = {"X-Api-Key": TEST_API_KEY}
STRUCTURE_PAYLOAD = {"drive_file_id": "1AbC_dummy", "page_range": [1, 5]}


class TestQuotaOnEndpoints:
    def test_annotate_is_refused_with_429_after_the_limit(self, client: TestClient) -> None:
        for _ in range(2):
            assert client.post("/annotate", json=annotate_payload(), headers=HEADERS).status_code == 200

        response = client.post("/annotate", json=annotate_payload(), headers=HEADERS)

        assert response.status_code == 429
        assert "上限" in response.json()["detail"]

    def test_structure_and_annotate_share_the_same_count(self, client: TestClient) -> None:
        """どちらも Vertex AI を呼ぶので、合わせて数える。"""
        assert client.post("/extract-structure", json=STRUCTURE_PAYLOAD, headers=HEADERS).status_code == 200
        assert client.post("/annotate", json=annotate_payload(), headers=HEADERS).status_code == 200

        response = client.post("/extract-structure", json=STRUCTURE_PAYLOAD, headers=HEADERS)

        assert response.status_code == 429

    def test_requests_without_a_valid_key_are_not_counted(self, client: TestClient) -> None:
        """キーの無い呼び出しで上限を使い切られないこと（401 が先）。"""
        for _ in range(5):
            assert client.post("/annotate", json=annotate_payload()).status_code == 401

        assert client.post("/annotate", json=annotate_payload(), headers=HEADERS).status_code == 200
