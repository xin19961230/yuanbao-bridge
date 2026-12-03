"""共享 fixtures：临时沙箱根目录。"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

# 让 tests 能 import server 包
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server import config  # noqa: E402


@pytest.fixture()
def sandbox(tmp_path, monkeypatch):
    """每个测试一个干净的沙箱根。"""
    root = tmp_path / "sandbox"
    root.mkdir()
    monkeypatch.setattr(config, "SANDBOX_ROOTS", [root.resolve()])
    return root
