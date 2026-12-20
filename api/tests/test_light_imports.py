"""API のモジュールを import しても重い推論ライブラリを読み込まないことのガード。

CI はテスト用の軽い依存（api/requirements-test.txt）だけを入れ、torch と
ultralytics は入れない。どこかのモジュールがそれらを import の時点で読み込む
ようになると CI が壊れるうえ、本番でも起動が遅くなる。ultralytics は推論が
必要になった時点で遅延 import する（api/detector.py）。

テストプロセス内では他のテストが既に何かを import している可能性があるため、
新しいインタプリタで確かめる。
"""

import pkgutil
import subprocess
import sys
from pathlib import Path

import api

HEAVY_MODULES = ("torch", "ultralytics")
REPO_ROOT = Path(__file__).resolve().parents[2]


def _api_modules() -> list[str]:
    """api パッケージ配下のテスト以外の全モジュール名を返す。"""
    return sorted(
        info.name
        for info in pkgutil.walk_packages(api.__path__, prefix="api.")
        if not info.name.startswith("api.tests")
    )


def test_collects_the_main_modules() -> None:
    modules = _api_modules()
    assert "api.main" in modules
    assert "api.detector" in modules
    assert "api.annotator.vertex" in modules


def test_importing_api_modules_does_not_load_torch_or_ultralytics() -> None:
    script = (
        "import importlib, sys\n"
        f"for name in {_api_modules()!r}:\n"
        "    importlib.import_module(name)\n"
        f"loaded = [m for m in {HEAVY_MODULES!r} if m in sys.modules]\n"
        "print(','.join(loaded))\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "", f"重いライブラリが読み込まれた: {result.stdout}"
