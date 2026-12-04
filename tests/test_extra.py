"""补充分支测试：超时杀进程树、500 兜底、loop-reset 坏参、审计截断、token 再生。"""
from __future__ import annotations

import json
import shutil

import pytest
from fastapi.testclient import TestClient

from server import config, security, tools
from server.app import app
from server.tools import ToolError

BASE = f"http://127.0.0.1:{config.PORT}"


@pytest.fixture()
def client(token):
    return TestClient(app, base_url=BASE)


@pytest.fixture()
def auth(token):
    return {"X-Bridge-Token": token}


@pytest.mark.skipif(not shutil.which("python"), reason="python not installed")
def test_cmd_timeout_kills_tree(sandbox, monkeypatch):
    """命令超时 → ToolError(timeout)，且进程树被清理（不挂起）。"""
    monkeypatch.setattr(config, "CMD_TIMEOUT_SECONDS", 0.5)
    s = sandbox / "sleepy.py"
    s.write_text("import time\ntime.sleep(30)\n", encoding="utf-8")
    with pytest.raises(ToolError) as ei:
        tools.tool_run_cmd({"cmd": f'python "{s}"'}, _confirmed=True)
    assert ei.value.code == "timeout"


def test_internal_error_is_500(client, auth, monkeypatch):
    """工具内部异常 → 500（且不泄漏细节）。"""
    def boom(args):
        raise RuntimeError("boom")

    monkeypatch.setitem(tools.TOOLS, "read_file", dict(tools.TOOLS["read_file"], fn=boom))
    r = client.post("/exec", headers=auth, json={"tool": "read_file", "args": {"path": "x"}})
    assert r.status_code == 500
    body = r.json()
    assert body["code"] == "internal_error"
    assert "boom" not in body["error"]


def test_loop_reset_bad_json_400(client, auth):
    r = client.post("/loop-reset", headers=auth, content=b"{bad")
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_json"


def test_loop_reset_requires_token(client):
    r = client.post("/loop-reset", json={"session_id": "s"})
    assert r.status_code == 403


def test_audit_truncates_long_fields():
    security.audit("trunc_test", args="x" * 2000)
    for h in security.audit_logger().handlers:
        h.flush()
    line = [ln for ln in config.AUDIT_FILE.read_text(encoding="utf-8").splitlines()
            if "trunc_test" in ln][-1]
    assert "..." in line and len(line) < 1500


def test_ensure_token_regenerates_short_file(monkeypatch, tmp_path):
    tok_file = tmp_path / "token"
    tok_file.write_text("short", encoding="utf-8")
    monkeypatch.setattr(config, "TOKEN_FILE", tok_file)
    tok = security.ensure_token()
    assert len(tok) >= 32
    assert tok_file.read_text(encoding="utf-8").strip() == tok


def test_write_file_too_large(sandbox, monkeypatch):
    monkeypatch.setattr(config, "WRITE_MAX_BYTES", 10)
    with pytest.raises(ToolError) as ei:
        tools.tool_write_file({"path": str(sandbox / "big.txt"), "content": "x" * 100})
    assert ei.value.code == "too_large"


def test_list_dir_truncation(sandbox, monkeypatch):
    monkeypatch.setattr(config, "LIST_MAX_ENTRIES", 3)
    for i in range(6):
        (sandbox / f"f{i}.txt").write_text("x", encoding="utf-8")
    out = tools.tool_list_dir({"path": str(sandbox)})
    assert "3 more entries truncated" in out


def test_write_file_to_existing_dir_is_clean_error(sandbox):
    """写目标是一个已存在的目录 → 应为业务错误（is_dir），而非 500。"""
    d = sandbox / "adir"
    d.mkdir()
    with pytest.raises(ToolError) as ei:
        tools.tool_write_file({"path": str(d), "content": "x"})
    assert ei.value.code == "is_dir"
