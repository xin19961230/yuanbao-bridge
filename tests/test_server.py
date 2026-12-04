"""API 集成测试 —— starlette TestClient（同步），覆盖认证/协议/确认/熔断全链路。"""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from server import config
from server.app import app

BASE = f"http://127.0.0.1:{config.PORT}"


@pytest.fixture()
def client(token):
    return TestClient(app, base_url=BASE)


@pytest.fixture()
def auth(token):
    return {"X-Bridge-Token": token}


def exec_req(client, auth, body) -> object:
    return client.post("/exec", headers=auth, json=body)


# ===========================================================================
# 健康检查与认证（RFC §2.2，P0-2）
# ===========================================================================

def test_health_no_token_ok(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["protocol_version"] == config.PROTOCOL_VERSION
    # P2-5：健康检查不泄漏沙箱根
    assert "sandbox_roots" not in r.json()


def test_health_bad_host_403(client):
    """P1-2：health 也必须做 Host 校验。"""
    r = client.get("/health", headers={"Host": "evil.com"})
    assert r.status_code == 403
    assert r.json()["code"] == "bad_host"


def test_exec_missing_token_403(client):
    r = client.post("/exec", json={"tool": "list_dir", "args": {"path": "C:\\"}})
    assert r.status_code == 403
    assert r.json()["code"] == "token_invalid"


def test_exec_wrong_token_403(client, auth):
    r = client.post("/exec", headers={"X-Bridge-Token": "wrong"}, json={
        "tool": "list_dir", "args": {"path": "C:\\"},
    })
    assert r.status_code == 403


def test_bad_host_403(client, auth):
    r = client.post("/exec", headers={**auth, "Host": "evil.com"}, json={
        "tool": "list_dir", "args": {"path": "C:\\"},
    })
    assert r.status_code == 403
    assert r.json()["code"] == "bad_host"


def test_config_requires_token(client):
    assert client.get("/config").status_code == 403


def test_config_returns_roots(client, auth, sandbox):
    r = client.get("/config", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert str(sandbox) in body["sandbox_roots"][0] or body["sandbox_roots"]


# ===========================================================================
# 协议与业务错误
# ===========================================================================

def test_confirm_token_wrong_type_400(client, auth):
    r = client.post("/exec", headers=auth, json={
        "tool": "run_cmd", "args": {"cmd": "git push"}, "confirm_token": {"a": 1},
    })
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_args"


def test_mock_page_served(client):
    r = client.get("/mock")
    assert r.status_code == 200
    assert 'id="chat"' in r.text and 'class="send"' in r.text
    assert "[[TOOL]]" in r.text


def test_mock_page_bad_host_403(client):
    r = client.get("/mock", headers={"Host": "evil.com"})
    assert r.status_code == 403


def test_display_safe_strips_zwsp():
    from server.app import _display_safe
    s = _display_safe("git push​ --force\x07")
    assert "​" not in s and "\x07" not in s
    assert "\\u200b" in s and "\\u0007" in s
    assert _display_safe("git push origin main\n第二行") == "git push origin main\n第二行"


def test_docs_endpoints_disabled(client):
    for path in ("/docs", "/openapi.json", "/redoc"):
        assert client.get(path).status_code == 404


def test_body_too_large_413(client, auth):
    big = "x" * (config.MAX_REQUEST_BYTES + 1024)
    r = client.post("/exec", headers=auth, json={"tool": "write_file", "args": {"path": "x", "content": big}})
    assert r.status_code == 413
    assert r.json()["code"] == "body_too_large"


def test_config_lists_tools(client, auth):
    r = client.get("/config", headers=auth)
    names = [t["name"] for t in r.json()["tools"]]
    assert set(names) == {"read_file", "list_dir", "write_file", "run_cmd"}


def test_exec_read_file(client, auth, sandbox):
    f = sandbox / "a.txt"
    f.write_text("你好桥", encoding="utf-8")
    r = exec_req(client, auth, {"tool": "read_file", "args": {"path": str(f)}})
    assert r.status_code == 200
    assert r.json()["ok"] is True and r.json()["result"] == "你好桥"


def test_unknown_tool_400(client, auth):
    r = exec_req(client, auth, {"tool": "nope", "args": {}})
    assert r.status_code == 400
    assert r.json()["code"] == "unknown_tool"


def test_invalid_json_400(client, auth):
    r = client.post("/exec", headers=auth, content=b"{bad")
    assert r.status_code == 400
    assert r.json()["code"] == "invalid_json"


def test_non_object_body_400(client, auth):
    r = client.post("/exec", headers=auth, json=[1, 2])
    assert r.status_code == 400


def test_path_escape_403(client, auth):
    r = exec_req(client, auth, {"tool": "read_file", "args": {"path": r"C:\Windows\win.ini"}})
    assert r.status_code == 403
    assert r.json()["code"] == "path_outside_sandbox"


def test_evil_cmd_403(client, auth):
    r = exec_req(client, auth, {"tool": "run_cmd", "args": {"cmd": "powershell -c evil"}})
    assert r.status_code == 403


def test_tool_error_is_200(client, auth, sandbox):
    r = exec_req(client, auth, {"tool": "read_file", "args": {"path": str(sandbox / "ghost.txt")}})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False and "not_found" in body["error"]


# ===========================================================================
# 确认流程（RFC §3.3）
# ===========================================================================

def test_confirm_flow(client, auth):
    if not __import__("shutil").which("git"):
        pytest.skip("git not installed")
    r1 = exec_req(client, auth, {
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "session_id": "cf",
    })
    b1 = r1.json()
    assert b1["ok"] is False and b1["need_confirm"] is True
    assert "git push origin main" in b1["confirm_question"]   # 完整命令展示
    assert b1["confirm_token"]

    r2 = exec_req(client, auth, {
        "tool": "run_cmd", "args": {"cmd": "git push origin main"},
        "confirm_token": b1["confirm_token"], "session_id": "cf",
    })
    assert r2.json()["ok"] is True


def test_confirm_token_replay_403(client, auth):
    if not __import__("shutil").which("git"):
        pytest.skip("git not installed")
    r1 = exec_req(client, auth, {
        "tool": "run_cmd", "args": {"cmd": "git push"}, "session_id": "rp",
    })
    tok = r1.json()["confirm_token"]
    body = {"tool": "run_cmd", "args": {"cmd": "git push"}, "confirm_token": tok, "session_id": "rp"}
    assert exec_req(client, auth, body).json()["ok"] is True
    r3 = exec_req(client, auth, body)
    assert r3.status_code == 403
    assert r3.json()["code"] == "bad_confirm_token"


def test_confirm_token_swap_args_403(client, auth):
    if not __import__("shutil").which("git"):
        pytest.skip("git not installed")
    r1 = exec_req(client, auth, {
        "tool": "run_cmd", "args": {"cmd": "git push origin main"}, "session_id": "sw",
    })
    tok = r1.json()["confirm_token"]
    r2 = exec_req(client, auth, {
        "tool": "run_cmd", "args": {"cmd": "git push origin evil"},
        "confirm_token": tok, "session_id": "sw",
    })
    assert r2.status_code == 403


def test_confirm_token_cross_session_403(client, auth):
    """为 session A 签发的 token 不能在 session B 使用。"""
    if not __import__("shutil").which("git"):
        pytest.skip("git not installed")
    r1 = exec_req(client, auth, {
        "tool": "run_cmd", "args": {"cmd": "git push"}, "session_id": "sess-A",
    })
    tok = r1.json()["confirm_token"]
    r2 = exec_req(client, auth, {
        "tool": "run_cmd", "args": {"cmd": "git push"},
        "confirm_token": tok, "session_id": "sess-B",
    })
    assert r2.status_code == 403
    assert r2.json()["code"] == "bad_confirm_token"


# ===========================================================================
# 熔断与手动继续
# ===========================================================================

def test_loop_breaker_429_then_reset(client, auth, sandbox):
    sid = "loop-reset"
    for _ in range(config.MAX_LOOP_DEPTH):
        r = exec_req(client, auth, {"tool": "list_dir", "args": {"path": str(sandbox)}, "session_id": sid})
        assert r.status_code == 200
    r = exec_req(client, auth, {"tool": "list_dir", "args": {"path": str(sandbox)}, "session_id": sid})
    assert r.status_code == 429
    assert r.json()["code"] == "loop_depth_exceeded"

    rr = client.post("/loop-reset", headers=auth, json={"session_id": sid})
    assert rr.status_code == 200
    r = exec_req(client, auth, {"tool": "list_dir", "args": {"path": str(sandbox)}, "session_id": sid})
    assert r.status_code == 200


# ===========================================================================
# 写入链路
# ===========================================================================

def test_write_with_trash(client, auth, sandbox):
    p = sandbox / "w.txt"
    p.write_text("v1", encoding="utf-8")
    r = exec_req(client, auth, {"tool": "write_file", "args": {"path": str(p), "content": "v2"}})
    assert r.json()["ok"] is True
    assert p.read_text(encoding="utf-8") == "v2"
    assert any(b.read_text(encoding="utf-8") == "v1" for b in (sandbox / ".trash").iterdir())


def test_audit_file_records_events(client, auth, sandbox):
    from server import security
    exec_req(client, auth, {"tool": "read_file", "args": {"path": str(sandbox / "nope.txt")}})
    f = sandbox / "ok.txt"
    f.write_text("ok", encoding="utf-8")
    exec_req(client, auth, {"tool": "read_file", "args": {"path": str(f)}})
    for h in security.audit_logger().handlers:
        h.flush()
    log = config.AUDIT_FILE.read_text(encoding="utf-8")
    assert "tool_error" in log
    # P1-6：成功执行记录目标路径
    assert "exec_ok" in log and "ok.txt" in log
