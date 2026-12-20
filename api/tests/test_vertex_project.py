"""Vertex AI の呼び先プロジェクトの解決順のテスト。

プロジェクト ID はコードに直書きせず、呼び出し時に次の順で解決する:
明示の引数 → VERTEX_PROJECT → GOOGLE_CLOUD_PROJECT。
ADC（google.auth.default）のプロジェクトは gcloud の既定や quota project に
左右され、別のプロジェクトへ課金する恐れがあるため使わない。テストでは
ADC がプロジェクトを返す状況をスタブで用意し、それでも使わないことを確かめる。
"""

import argparse

import google.auth
import pytest

from api.annotator import vertex

PROJECT_ENV_VARS = ("VERTEX_PROJECT", "GOOGLE_CLOUD_PROJECT")


@pytest.fixture(autouse=True)
def _clear_project_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """手元の環境変数がテストに漏れないよう消しておく。"""
    for name in PROJECT_ENV_VARS:
        monkeypatch.delenv(name, raising=False)


def _stub_adc(monkeypatch: pytest.MonkeyPatch, project: str | None) -> list[int]:
    """google.auth.default をスタブし、呼ばれた回数を記録するリストを返す。"""
    calls: list[int] = []

    def fake_default(*_args, **_kwargs):
        calls.append(1)
        return object(), project

    monkeypatch.setattr(google.auth, "default", fake_default)
    return calls


def test_hardcoded_default_project_is_removed() -> None:
    assert not hasattr(vertex, "DEFAULT_PROJECT")


def test_explicit_argument_wins(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VERTEX_PROJECT", "env-vertex")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "env-gcp")
    calls = _stub_adc(monkeypatch, "adc-project")
    assert vertex.resolve_project("test-project") == "test-project"
    assert calls == []


def test_vertex_project_env_is_next(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VERTEX_PROJECT", "env-vertex")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "env-gcp")
    calls = _stub_adc(monkeypatch, "adc-project")
    assert vertex.resolve_project() == "env-vertex"
    assert calls == []


def test_google_cloud_project_env_is_used_without_vertex_project(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "env-gcp")
    calls = _stub_adc(monkeypatch, "adc-project")
    assert vertex.resolve_project() == "env-gcp"
    assert calls == []


def test_empty_env_values_are_treated_as_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VERTEX_PROJECT", "")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "env-gcp")
    assert vertex.resolve_project() == "env-gcp"


def test_adc_project_is_not_used(monkeypatch: pytest.MonkeyPatch) -> None:
    # ADC がプロジェクトを返しても、それに頼らず例外にする
    calls = _stub_adc(monkeypatch, "adc-project")
    with pytest.raises(vertex.VertexProjectNotConfiguredError):
        vertex.resolve_project()
    assert calls == []


def test_raises_with_guidance_when_nothing_is_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_adc(monkeypatch, "adc-project")
    monkeypatch.setenv("VERTEX_PROJECT", "")
    with pytest.raises(vertex.VertexProjectNotConfiguredError) as excinfo:
        vertex.resolve_project()
    message = str(excinfo.value)
    assert "VERTEX_PROJECT" in message
    assert "--project" in message
    # ADC への誘導はしない（gcloud の既定に頼る運用へ戻さない）
    assert "application-default" not in message


def test_create_client_raises_without_project(monkeypatch: pytest.MonkeyPatch) -> None:
    from google import genai

    monkeypatch.setattr(genai, "Client", lambda **kw: pytest.fail("Client を作ってはいけない"))
    _stub_adc(monkeypatch, "adc-project")
    with pytest.raises(vertex.VertexProjectNotConfiguredError):
        vertex.create_client()


def test_create_client_passes_resolved_project(monkeypatch: pytest.MonkeyPatch) -> None:
    from google import genai

    captured: dict = {}

    def fake_client(**kwargs):
        captured.update(kwargs)
        return "client"

    monkeypatch.setattr(genai, "Client", fake_client)
    monkeypatch.setenv("VERTEX_PROJECT", "test-project")
    _stub_adc(monkeypatch, "adc-project")

    assert vertex.create_client() == "client"
    assert captured["project"] == "test-project"
    assert captured["vertexai"] is True


def test_create_client_prefers_explicit_project(monkeypatch: pytest.MonkeyPatch) -> None:
    from google import genai

    captured: dict = {}
    monkeypatch.setattr(genai, "Client", lambda **kw: captured.update(kw))
    monkeypatch.setenv("VERTEX_PROJECT", "env-vertex")

    vertex.create_client("test-project", "test-location")
    assert captured["project"] == "test-project"
    assert captured["location"] == "test-location"


def test_project_argument_defaults_to_none_and_is_resolved_lazily(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # パーサを作る時点（import 時・起動時）に ADC を引かない
    calls = _stub_adc(monkeypatch, "adc-project")
    parser = argparse.ArgumentParser()
    vertex.add_model_arguments(parser)
    args = parser.parse_args([])
    assert args.project is None
    assert calls == []
    assert parser.parse_args(["--project", "test-project"]).project == "test-project"
