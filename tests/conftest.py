"""共享 fixtures：临时沙箱根 + 隔离的 STATE_DIR（token/审计不污染用户主目录）。"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

# 必须在 import server.* 之前设置：config 在模块导入时读取环境变量
_TMP_STATE = tempfile.mkdtemp(prefix="yb-state-")
os.environ["YB_STATE_DIR"] = _TMP_STATE

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest  # noqa: E402

from server import config, security  # noqa: E402

# 服务端启动时应保证默认沙箱根存在；测试环境同样确保，避免 cwd 缺失
for _root in config.SANDBOX_ROOTS:
    _root.mkdir(parents=True, exist_ok=True)


@pytest.fixture(autouse=True)
def _clean_globals():
    """每个用例重置内存态：熔断计数、confirm token。"""
    security._EXEC_COUNTS.clear()
    security._CONFIRM_TOKENS.clear()
    yield
    security._EXEC_COUNTS.clear()
    security._CONFIRM_TOKENS.clear()


@pytest.fixture()
def sandbox(tmp_path, monkeypatch):
    """每个测试一个干净的沙箱根。"""
    root = tmp_path / "sandbox"
    root.mkdir()
    monkeypatch.setattr(config, "SANDBOX_ROOTS", [root.resolve()])
    return root


@pytest.fixture()
def token():
    from server.app import _BRIDGE_TOKEN
    return _BRIDGE_TOKEN
