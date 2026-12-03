"""API 集成测试：httpx AsyncClient 走完整 HTTP 链路。"""
from __future__ import annotations

import pytest
import httpx

from server import config, security
from server.app import app

HEADERS = {"Origin": "https://yuanbao.tencent.com"}


@pytest.fixture()
def client(sandbox, monkeypatch):
    """每次测试重置熔断计数，避免用例间串扰。"""
    security._EXEC_COUNTS.clear()
    security._CONFIRM_TOKENS.clear()
    transport = httpx.ASGITransport(app=app)
    return httpx.Client(transport=transport, base_url="http://127.0.0.1:8765")


def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["protocol_version"] == config.PROTOCOL_VERSION


def test_exec_read_file(client, sandbox):
    (sandbox / "a.txt").write_text("你好桥", encoding="utf-8")
    r = client.post("/exec", headers=HEADERS, json={
        "tool": "read_file", "args": {"path": str(sandbox / "a.txt")},
    })
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["result"] == "你好桥"


def test_exec_unknown_tool(client):
    r = client.post("/exec", headers=HEADERS, json={"tool": "nope", "args": {}})
    assert r.status_code == 400
    assert "unknown_tool" in r.json()["code"]


def test_exec_path_escape_403(client, sandbox):
    r = client.post("/exec", headers=HEADERS, json={
        "tool": "read_file", "args": {"path": r"C:\Windows\win.ini"},
    })
    assert r.status_code == 403
    assert r.json()["code"] == "path_outside_sandbox"


def test_exec_evil_cmd_403(client):
    r = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "rm -rf /"},
    })
    assert r.status_code == 403


def test_exec_evil_origin_403(client):
    r = client.post("/exec", headers={"Origin": "https://evil.com"}, json={
        "tool": "list_dir", "args": {"path": "C:\\"},
    })
    assert r.status_code == 403


def test_exec_tool_error_is_200(client, sandbox):
    """文件不存在 → 200 + ok:false（业务态，模型可重试）。"""
    r = client.post("/exec", headers=HEADERS, json={
        "tool": "read_file", "args": {"path": str(sandbox / "ghost.txt")},
    })
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert "not_found" in body["error"]


def test_exec_bad_json_400(client):
    r = client.post("/exec", headers=HEADERS, content=b"{not json")
    assert r.status_code == 400


def test_exec_non_object_body_400(client):
    r = client.post("/exec", headers=HEADERS, json=[1, 2, 3])
    assert r.status_code == 400


def test_exec_loop_breaker_429(client, sandbox):
    for i in range(config.MAX_LOOP_DEPTH):
        r = client.post("/exec", headers=HEADERS, json={
            "tool": "list_dir", "args": {"path": str(sandbox)},
            "session_id": "loop-sess",
        })
        assert r.status_code == 200
    r = client.post("/exec", headers=HEADERS, json={
        "tool": "list_dir", "args": {"path": str(sandbox)},
        "session_id": "loop-sess",
    })
    assert r.status_code == 429
    assert r.json()["code"] == "loop_depth_exceeded"


def test_exec_need_confirm_flow(client):
    """git push → need_confirm + token → 带 token 重放成功。"""
    r1 = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "session_id": "confirm-sess",
    })
    assert r1.status_code == 200
    b1 = r1.json()
    assert b1["ok"] is False
    assert b1["need_confirm"] is True
    assert b1["confirm_token"]

    r2 = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "confirm_token": b1["confirm_token"],
        "session_id": "confirm-sess",
    })
    assert r2.status_code == 200
    assert r2.json()["ok"] is True


def test_confirm_token_replay_rejected(client):
    """token 一次性：确认后重放同一 token 必须失败。"""
    r1 = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "session_id": "replay-sess",
    })
    tok = r1.json()["confirm_token"]
    r2 = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "confirm_token": tok, "session_id": "replay-sess",
    })
    assert r2.json()["ok"] is True
    r3 = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "confirm_token": tok, "session_id": "replay-sess",
    })
    assert r3.status_code == 403
    assert r3.json()["code"] == "bad_confirm_token"


def test_confirm_token_cannot_swap_args(client):
    """为命令 A 签发的 token 不能用于命令 B（args_hash 绑定）。"""
    r1 = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "session_id": "swap-sess",
    })
    tok = r1.json()["confirm_token"]
    r2 = client.post("/exec", headers=HEADERS, json={
        "tool": "run_cmd", "args": {"cmd": "git push origin evil"},
        "confirm_token": tok, "session_id": "swap-sess",
    })
    assert r2.status_code == 403
    assert r2.json()["code"] == "bad_confirm_token"


def test_exec_write_with_trash(client, sandbox):
    p = sandbox / "w.txt"
    p.write_text("v1", encoding="utf-8")
    r = client.post("/exec", headers=HEADERS, json={
        "tool": "write_file",
        "args": {"path": str(p), "content": "v2"},
    })
    assert r.json()["ok"] is True
    assert p.read_text(encoding="utf-8") == "v2"
    assert any(b.read_text(encoding="utf-8") == "v1" for b in (sandbox / ".trash").iterdir())


def test_missing_origin_allowed(client):
    """GM 请求缺 Origin 头 → 放行（回环绑定是主防线）。"""
    r = client.post("/exec", json={
        "tool": "list_dir", "args": {"path": str(sandbox_root_for(client))},
    })
    # sandbox fixture 由 conftest 提供；此测试主要验证不因缺头 403
    assert r.status_code != 403 or r.json()["code"] != "bad_origin"


def sandbox_root_for(client):
    from server import config
    return config.SANDBOX_ROOTS[0]
