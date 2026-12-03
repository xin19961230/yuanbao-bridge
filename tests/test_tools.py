"""工具层测试 —— RFC v2 §2.3 argv 引擎模式表 + 文件工具 + .trash 顺序。"""
from __future__ import annotations

import shutil

import pytest

from server import config, security, tools
from server.tools import NeedsConfirm, ToolError


# ===========================================================================
# 文件工具
# ===========================================================================

class TestReadFile:
    def test_basic_utf8(self, sandbox):
        f = sandbox / "a.txt"
        f.write_text("hello 元宝", encoding="utf-8")
        assert tools.tool_read_file({"path": str(f)}) == "hello 元宝"

    def test_gbk(self, sandbox):
        f = sandbox / "g.txt"
        f.write_bytes("中文".encode("gbk"))
        assert tools.tool_read_file({"path": str(f)}) == "中文"

    def test_missing(self, sandbox):
        with pytest.raises(ToolError) as ei:
            tools.tool_read_file({"path": str(sandbox / "no.txt")})
        assert ei.value.code == "not_found"

    def test_binary_hex_preview(self, sandbox):
        f = sandbox / "b.bin"
        f.write_bytes(b"\x00\x01\x02" * 10)
        out = tools.tool_read_file({"path": str(f)})
        assert "binary file" in out and "hex" in out

    def test_dir_is_error(self, sandbox):
        with pytest.raises(ToolError) as ei:
            tools.tool_read_file({"path": str(sandbox)})
        assert ei.value.code == "is_dir"

    def test_outside_sandbox(self, sandbox):
        with pytest.raises(security.SecurityError):
            tools.tool_read_file({"path": r"C:\Windows\win.ini"})

    def test_too_large(self, sandbox, monkeypatch):
        monkeypatch.setattr(config, "READ_MAX_BYTES", 10)
        f = sandbox / "big.txt"
        f.write_text("x" * 100)
        with pytest.raises(ToolError) as ei:
            tools.tool_read_file({"path": str(f)})
        assert ei.value.code == "too_large"

    def test_result_truncation(self, sandbox, monkeypatch):
        monkeypatch.setattr(config, "RESULT_MAX_BYTES", 50)
        f = sandbox / "long.txt"
        f.write_text("y" * 500, encoding="utf-8")
        out = tools.tool_read_file({"path": str(f)})
        assert out.endswith("[...truncated...]")


class TestListDir:
    def test_basic(self, sandbox):
        (sandbox / "b.txt").write_text("x")
        (sandbox / "sub").mkdir()
        out = tools.tool_list_dir({"path": str(sandbox)})
        assert "b.txt" in out and "sub" in out and "DIR" in out

    def test_empty(self, sandbox):
        assert tools.tool_list_dir({"path": str(sandbox)}) == "(empty directory)"

    def test_outside(self, sandbox):
        with pytest.raises(security.SecurityError):
            tools.tool_list_dir({"path": r"C:\Windows"})


class TestWriteFile:
    def test_create(self, sandbox):
        p = sandbox / "new.txt"
        msg = tools.tool_write_file({"path": str(p), "content": "第一次"})
        assert p.read_text(encoding="utf-8") == "第一次"
        assert "written" in msg

    def test_overwrite_backs_up(self, sandbox):
        p = sandbox / "w.txt"
        p.write_text("旧", encoding="utf-8")
        tools.tool_write_file({"path": str(p), "content": "新"})
        assert p.read_text(encoding="utf-8") == "新"
        backups = list((sandbox / ".trash").iterdir())
        assert len(backups) == 1
        assert backups[0].read_text(encoding="utf-8") == "旧"

    def test_double_overwrite_keeps_all_versions(self, sandbox):
        """RFC §3.2：时间戳+纳秒命名，连环覆盖每版都保留。"""
        p = sandbox / "w2.txt"
        p.write_text("v1", encoding="utf-8")
        tools.tool_write_file({"path": str(p), "content": "v2"})
        tools.tool_write_file({"path": str(p), "content": "v3"})
        contents = sorted(b.read_text(encoding="utf-8") for b in (sandbox / ".trash").iterdir())
        assert contents == ["v1", "v2"]

    def test_trash_write_rejected(self, sandbox):
        """P1-7：.trash 读可以，写不行（防先毁备份再毁原件）。"""
        # 先制造一次备份，确保 .trash 存在
        p = sandbox / "seed.txt"
        p.write_text("s", encoding="utf-8")
        tools.tool_write_file({"path": str(p), "content": "s2"})
        with pytest.raises(ToolError) as ei:
            tools.tool_write_file({"path": str(sandbox / ".trash" / "x.txt"), "content": "evil"})
        assert ei.value.code == "invalid_args"

    def test_sandbox_root_rejected(self, sandbox):
        with pytest.raises(ToolError) as ei:
            tools.tool_write_file({"path": str(sandbox), "content": "x"})
        assert ei.value.code == "invalid_args"

    def test_outside_rejected(self, sandbox, tmp_path):
        with pytest.raises(security.SecurityError):
            tools.tool_write_file({"path": str(tmp_path / "evil.txt"), "content": "x"})

    def test_missing_content(self, sandbox):
        with pytest.raises(ToolError) as ei:
            tools.tool_write_file({"path": str(sandbox / "x.txt")})
        assert ei.value.code == "invalid_args"

    def test_atomic_replace_leaves_no_tmp(self, sandbox):
        p = sandbox / "a.txt"
        tools.tool_write_file({"path": str(p), "content": "one"})
        tools.tool_write_file({"path": str(p), "content": "two"})
        leftovers = [x.name for x in sandbox.iterdir() if ".ybtmp" in x.name]
        assert leftovers == []


# ===========================================================================
# run_cmd argv 引擎（RFC §2.3 模式表，P0-1）
# ===========================================================================

def _have(prog: str) -> bool:
    p = shutil.which(prog)
    return bool(p and p.lower().endswith(".exe"))


class TestCmdMetacharDefense:
    @pytest.mark.parametrize("cmd", [
        "git status && whoami",
        "dir | findstr x",
        "echo hi > x.txt",
        "type < x",
        "echo `x`",
        "echo %PATH%",
        "echo a^&b",
        "git status !delayed",
        "git status\nwhoami",
        "git status; whoami",
        "python 'x.py'",
    ])
    def test_rejected(self, cmd):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": cmd})
        assert ei.value.code in ("cmd_not_allowed", "invalid_path", "invalid_args")


class TestGitPatterns:
    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_status_auto(self):
        out = tools.tool_run_cmd({"cmd": "git status"})
        assert "exit" in out

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_version_auto(self):
        out = tools.tool_run_cmd({"cmd": "git --version"})
        assert "git version" in out.lower()

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_git_exe_suffix_ok(self):
        out = tools.tool_run_cmd({"cmd": "git.exe --version"})
        assert "git version" in out.lower()

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_push_needs_confirm(self):
        with pytest.raises(NeedsConfirm) as ei:
            tools.tool_run_cmd({"cmd": "git push origin main"})
        assert "git push origin main" in ei.value.cmd

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_push_confirmed_runs(self, sandbox):
        # 无 remote 时 git push 会失败退出，但命令被执行（exit N 已返回即是引擎放行）
        out = tools.tool_run_cmd({"cmd": "git push"}, _confirmed=True)
        assert "exit" in out

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    @pytest.mark.parametrize("cmd", [
        "git -c alias.x=!whoami x",          # 复审实测攻击向量（被 ! 字符层先拦）
        "git config user.name x",
        "git --upload-pack=x status",
        "git rm file",
        "git clean -fdx",
        "git unknown-subcommand",
    ])
    def test_deny_forms(self, cmd):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": cmd})
        assert ei.value.code == "cmd_not_allowed"


class TestPythonPatterns:
    @pytest.mark.skipif(not _have("python"), reason="python not installed")
    def test_version_auto(self):
        out = tools.tool_run_cmd({"cmd": "python --version"})
        assert "Python" in out

    @pytest.mark.skipif(not _have("python"), reason="python not installed")
    @pytest.mark.parametrize("cmd", ["python -c \"print(1)\"", "python -m http.server", "python -"])
    def test_code_execution_denied(self, cmd):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": cmd})
        assert ei.value.code == "cmd_not_allowed"

    @pytest.mark.skipif(not _have("python"), reason="python not installed")
    def test_sandbox_script_needs_confirm(self, sandbox):
        s = sandbox / "s.py"
        s.write_text('print("hi-from-script")', encoding="utf-8")
        with pytest.raises(NeedsConfirm):
            tools.tool_run_cmd({"cmd": f'python "{s}"'})

    @pytest.mark.skipif(not _have("python"), reason="python not installed")
    def test_sandbox_script_confirmed_runs(self, sandbox):
        s = sandbox / "s.py"
        s.write_text('print("hi-from-script")', encoding="utf-8")
        out = tools.tool_run_cmd({"cmd": f'python "{s}"'}, _confirmed=True)
        assert "hi-from-script" in out and "exit 0" in out

    @pytest.mark.skipif(not _have("python"), reason="python not installed")
    def test_outside_script_denied(self, sandbox, tmp_path):
        s = tmp_path / "evil.py"
        s.write_text('print(1)', encoding="utf-8")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": f'python "{s}"'})


class TestNodePatterns:
    @pytest.mark.skipif(not _have("node"), reason="node not installed")
    def test_version_auto(self):
        out = tools.tool_run_cmd({"cmd": "node --version"})
        assert "v" in out

    @pytest.mark.skipif(not _have("node"), reason="node not installed")
    @pytest.mark.parametrize("cmd", ["node -e \"console.log(1)\"", "node --eval x", "node -p 1"])
    def test_eval_denied(self, cmd):
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": cmd})

    @pytest.mark.skipif(not _have("node"), reason="node not installed")
    def test_sandbox_script_needs_confirm(self, sandbox):
        s = sandbox / "s.js"
        s.write_text('console.log("js-ok")', encoding="utf-8")
        with pytest.raises(NeedsConfirm):
            tools.tool_run_cmd({"cmd": f'node "{s}"'})


class TestPipPatterns:
    def test_install_denied(self):
        if not shutil.which("pip"):
            pytest.skip("pip executable not on PATH")
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": "pip install requests"})
        assert ei.value.code == "cmd_not_allowed"

    def test_list_allowed(self):
        p = shutil.which("pip")
        if not p:
            pytest.skip("pip executable not on PATH")
        if not p.lower().endswith(".exe"):
            pytest.skip("pip resolves to a script wrapper here")
        out = tools.tool_run_cmd({"cmd": "pip list"})
        assert "exit" in out


class TestOtherPrograms:
    def test_npm_wrapper_rejected(self):
        """npm 在 Windows 是 .cmd 垫片；.cmd 一律拒（P0-1 规则 2）。"""
        if not shutil.which("npm"):
            pytest.skip("npm not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": "npm --version"})

    def test_npx_rejected(self):
        if not shutil.which("npx"):
            pytest.skip("npx not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": "npx cowsay hi"})

    def test_notepad_denied(self):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": "notepad"})
        assert ei.value.code == "cmd_not_allowed"

    def test_echo_builtin_rejected(self):
        """echo 是 cmd 内建，无 echo.exe → 拒（由文件工具覆盖该需求）。"""
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": "echo hello"})

    def test_prefix_boundary(self):
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": "gitx status"})

    def test_findstr_path_outside_denied(self, sandbox):
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        outside = "C:\\Windows\\win.ini"
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": 'findstr hello "%s"' % outside})

    def test_findstr_path_inside_ok(self, sandbox):
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        f = sandbox / "t.txt"
        f.write_text("hello world\n", encoding="utf-8")
        out = tools.tool_run_cmd({"cmd": f'findstr hello "{f}"'})
        assert "hello world" in out

    def test_findstr_f_switch_denied(self, sandbox):
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": 'findstr /f:list.txt hello'})


# ===========================================================================
# 引擎通用
# ===========================================================================

def test_empty_cmd():
    with pytest.raises(ToolError) as ei:
        tools.tool_run_cmd({"cmd": "   "})
    assert ei.value.code == "invalid_args"


def test_audit_records_denials(sandbox):
    try:
        tools.tool_run_cmd({"cmd": "notepad"})
    except security.SecurityError:
        pass
    for h in security.audit_logger().handlers:
        h.flush()
    assert "cmd_denied" in config.AUDIT_FILE.read_text(encoding="utf-8")
