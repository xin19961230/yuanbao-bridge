"""安全层测试 —— RFC v2 §3.2 路径矩阵 + token/Host + confirm + 熔断 + 分词器 + 审计。"""
from __future__ import annotations

import os
import time
from pathlib import Path

import pytest

from server import config, security


# ===========================================================================
# 路径沙箱矩阵（RFC §3.2 / §4.2 逐项）
# ===========================================================================

class TestPathMatrix:
    def test_inside_ok(self, sandbox):
        p = security.validate_path(str(sandbox / "a.txt"))
        assert str(sandbox) in str(p)

    def test_root_itself_ok(self, sandbox):
        security.validate_path(str(sandbox))

    def test_forward_slash_inside_ok(self, sandbox):
        raw = str(sandbox).replace("\\", "/") + "/a.txt"
        security.validate_path(raw)

    def test_case_insensitive_inside_ok(self, sandbox):
        raw = str(sandbox).upper() + "\\A.TXT"
        security.validate_path(raw)   # commonpath 在 Windows 做 normcase

    def test_traversal_rejected(self, sandbox):
        # ".." 组件先被尾点预检拦截（invalid_path）；含 .. 的绝对路径也必然越界
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path(str(sandbox / ".." / "outside.txt"))
        assert ei.value.code in ("invalid_path", "path_outside_sandbox")

    def test_deep_traversal_rejected(self, sandbox):
        evil = str(sandbox) + "\\..\\..\\..\\Windows\\win.ini"
        with pytest.raises(security.SecurityError):
            security.validate_path(evil)

    def test_device_namespace_rejected(self, sandbox):
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path("\\\\?\\" + str(sandbox) + "\\x.txt")
        assert ei.value.code == "invalid_path"

    def test_device_dos_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            security.validate_path("\\\\.\\C:\\x.txt")

    def test_unc_rejected(self, sandbox):
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path("\\\\attacker\\share\\x.txt")
        assert ei.value.code == "invalid_path"

    def test_forward_slash_unc_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            security.validate_path("//attacker/share/x.txt")

    def test_drive_relative_rejected(self, sandbox):
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path("C:relative.txt")
        assert ei.value.code == "invalid_path"

    def test_bare_drive_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            security.validate_path("C:")

    def test_other_drive_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            security.validate_path("D:\\x.txt")

    def test_relative_rejected(self, sandbox):
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path("data/x.txt")
        assert ei.value.code == "invalid_path"

    def test_empty_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            security.validate_path("")

    def test_trailing_dot_rejected(self, sandbox):
        """Win32 剥离尾点 → 静默操作非预期文件（复审实测项）。"""
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path(str(sandbox) + "\\note.txt.")
        assert ei.value.code == "invalid_path"

    def test_trailing_space_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            security.validate_path(str(sandbox) + "\\note.txt ")

    def test_ads_rejected(self, sandbox):
        """NTFS 备用数据流 file.txt:stream。"""
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path(str(sandbox / "note.txt") + ":hidden")
        assert ei.value.code == "invalid_path"

    @pytest.mark.parametrize("name", ["CON", "con.txt", "NUL", "COM1", "LPT9", "aux.log"])
    def test_reserved_names_rejected(self, sandbox, name):
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path(str(sandbox / name))
        assert ei.value.code == "invalid_path"

    def test_sibling_prefix_trap_rejected(self, sandbox, tmp_path):
        """同级前缀陷阱：sandbox-evil ≠ sandbox。"""
        evil = tmp_path / "sandbox-evil"
        evil.mkdir()
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path(str(evil / "x.txt"))
        assert ei.value.code == "path_outside_sandbox"

    def test_junction_escape_rejected(self, sandbox, tmp_path):
        """junction 指向沙箱外 → realpath 解析后必须拒绝。"""
        outside = tmp_path / "outside_dir"
        outside.mkdir()
        (outside / "secret.txt").write_text("secret", encoding="utf-8")
        link = sandbox / "jump"
        try:
            import _winapi
            _winapi.CreateJunction(str(outside), str(link))
        except (OSError, AttributeError, FileNotFoundError):
            pytest.skip("junction not supported in this environment")
        with pytest.raises(security.SecurityError) as ei:
            security.validate_path(str(link / "secret.txt"))
        assert ei.value.code == "path_outside_sandbox"

    def test_create_missing_file_inside_ok(self, sandbox):
        p = security.validate_path_for_create(str(sandbox / "new" / "x.txt"))
        assert "new" in str(p)

    def test_create_missing_file_outside_rejected(self, sandbox, tmp_path):
        with pytest.raises(security.SecurityError):
            security.validate_path_for_create(str(tmp_path / "evil" / "x.txt"))

    def test_is_trash_path(self, sandbox):
        assert security.is_trash_path(Path(os.path.realpath(sandbox / ".trash" / "x")))
        assert not security.is_trash_path(Path(os.path.realpath(sandbox / "x")))

    def test_is_sandbox_root(self, sandbox):
        assert security.is_sandbox_root(Path(os.path.realpath(sandbox)))


# ===========================================================================
# Bridge Token + Host（RFC §2.2，P0-2）
# ===========================================================================

class TestAuth:
    def test_ensure_token_persists(self):
        t1 = security.ensure_token()
        t2 = security.ensure_token()
        assert t1 == t2 and len(t1) >= 32
        assert config.TOKEN_FILE.exists()

    def test_check_token_ok(self):
        security.check_token("abc123", "abc123")

    def test_check_token_wrong(self):
        with pytest.raises(security.SecurityError) as ei:
            security.check_token("wrong", "right")
        assert ei.value.code == "token_invalid"

    def test_check_token_missing(self):
        with pytest.raises(security.SecurityError):
            security.check_token(None, "right")

    @pytest.mark.parametrize("host", [f"127.0.0.1:{config.PORT}", f"localhost:{config.PORT}"])
    def test_host_allowed(self, host):
        security.check_host(host)

    @pytest.mark.parametrize("host", ["evil.com", "127.0.0.1:9999", None, "192.168.1.5:8765"])
    def test_host_rejected(self, host):
        with pytest.raises(security.SecurityError) as ei:
            security.check_host(host)
        assert ei.value.code == "bad_host"

    def test_custom_port_host(self, monkeypatch):
        """YB_PORT 改端口后，Host 校验应随当前端口动态变化。"""
        monkeypatch.setattr(config, "PORT", 9123)
        security.check_host("127.0.0.1:9123")
        security.check_host("localhost:9123")
        with pytest.raises(security.SecurityError):
            security.check_host("127.0.0.1:8765")


# ===========================================================================
# confirm token（RFC §3.3）
# ===========================================================================

class TestConfirmToken:
    def test_roundtrip(self):
        tok = security.make_confirm_token("h")
        assert security.consume_confirm_token(tok, "h")

    def test_one_time(self):
        tok = security.make_confirm_token("h")
        security.consume_confirm_token(tok, "h")
        assert not security.consume_confirm_token(tok, "h")

    def test_wrong_hash(self):
        tok = security.make_confirm_token("hash-a")
        assert not security.consume_confirm_token(tok, "hash-b")

    def test_expired(self, monkeypatch):
        monkeypatch.setattr(config, "CONFIRM_TOKEN_TTL_SECONDS", -1)
        tok = security.make_confirm_token("h")
        assert not security.consume_confirm_token(tok, "h")

    def test_unknown(self):
        assert not security.consume_confirm_token("nope", "h")

    def test_hash_args_binds_tool_and_args(self):
        a = security.hash_args("run_cmd", {"cmd": "git push"})
        b = security.hash_args("run_cmd", {"cmd": "git push "})
        c = security.hash_args("read_file", {"cmd": "git push"})
        assert a != b and a != c


# ===========================================================================
# 熔断
# ===========================================================================

class TestLoopBreaker:
    def test_trips_at_limit(self):
        for _ in range(config.MAX_LOOP_DEPTH):
            security.check_loop_breaker("s")
        with pytest.raises(security.SecurityError) as ei:
            security.check_loop_breaker("s")
        assert ei.value.code == "loop_depth_exceeded"

    def test_reset(self):
        for _ in range(config.MAX_LOOP_DEPTH):
            security.check_loop_breaker("s")
        security.reset_loop_breaker("s")
        security.check_loop_breaker("s")

    def test_window_rolls(self, monkeypatch):
        monkeypatch.setattr(config, "LOOP_WINDOW_SECONDS", 0.05)
        monkeypatch.setattr(config, "MAX_LOOP_DEPTH", 2)
        security.check_loop_breaker("w")
        security.check_loop_breaker("w")
        time.sleep(0.08)
        security.check_loop_breaker("w")

    def test_sessions_independent(self, monkeypatch):
        monkeypatch.setattr(config, "MAX_LOOP_DEPTH", 1)
        security.check_loop_breaker("a")
        security.check_loop_breaker("b")


# ===========================================================================
# 严格分词器（RFC §2.3 规则 4）
# ===========================================================================

class TestTokenizer:
    def test_plain(self):
        assert security.tokenize_cmd("git status") == ["git", "status"]

    def test_quoted_path_with_space(self):
        toks = security.tokenize_cmd('python "C:\\my dir\\s.py" arg1')
        assert toks == ["python", "C:\\my dir\\s.py", "arg1"]

    def test_unterminated_quote(self):
        with pytest.raises(security.SecurityError):
            security.tokenize_cmd('python "C:\\x')

    def test_single_quote_rejected(self):
        with pytest.raises(security.SecurityError):
            security.tokenize_cmd("python 'x.py'")

    def test_escaped_quote_rejected(self):
        with pytest.raises(security.SecurityError):
            security.tokenize_cmd('python "a\\"b"')

    def test_quote_glued_to_next(self):
        with pytest.raises(security.SecurityError):
            security.tokenize_cmd('python "a"b')

    def test_empty(self):
        with pytest.raises(security.SecurityError):
            security.tokenize_cmd("   ")


# ===========================================================================
# 审计日志（RFC §3.5）
# ===========================================================================

def test_audit_writes_to_file():
    security.audit("unit_test_event", tool="read_file", detail="hello")
    for h in security.audit_logger().handlers:
        h.flush()
    content = config.AUDIT_FILE.read_text(encoding="utf-8")
    assert "unit_test_event" in content
    assert "tool=read_file" in content
