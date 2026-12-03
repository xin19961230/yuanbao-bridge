"""工具层单元测试：read_file / list_dir / write_file / run_cmd。"""
from __future__ import annotations

from pathlib import Path

import pytest

from server import config, tools


# ---------------------------------------------------------------------------
# read_file
# ---------------------------------------------------------------------------

def test_read_file_basic(sandbox):
    f = sandbox / "a.txt"
    f.write_text("hello 元宝", encoding="utf-8")
    assert tools.tool_read_file({"path": str(f)}) == "hello 元宝"


def test_read_file_gbk(sandbox):
    f = sandbox / "gbk.txt"
    f.write_bytes("中文内容".encode("gbk"))
    assert tools.tool_read_file({"path": str(f)}) == "中文内容"


def test_read_file_missing(sandbox):
    with pytest.raises(tools.ToolError) as ei:
        tools.tool_read_file({"path": str(sandbox / "nope.txt")})
    assert ei.value.code == "not_found"


def test_read_file_outside_sandbox(sandbox):
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_read_file({"path": r"C:\Windows\System32\drivers\etc\hosts"})
    assert ei.value.code == "path_outside_sandbox"


def test_read_file_traversal_escape(sandbox):
    """..\ 穿越必须被拦截。"""
    from server import security
    evil = str(sandbox / ".." / ".." / ".." / "Windows" / "win.ini")
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_read_file({"path": evil})
    assert ei.value.code == "path_outside_sandbox"


def test_read_file_unc_rejected(sandbox):
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_read_file({"path": r"\\server\share\x.txt"})
    assert ei.value.code == "invalid_path"


def test_read_file_binary_summary(sandbox):
    f = sandbox / "bin.dat"
    f.write_bytes(b"\x00\x01\x02" * 10)
    result = tools.tool_read_file({"path": str(f)})
    assert "binary" in result


def test_read_file_relative_rejected(sandbox):
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_read_file({"path": "relative/x.txt"})
    assert ei.value.code == "invalid_path"


def test_read_file_dir_is_error(sandbox):
    with pytest.raises(tools.ToolError) as ei:
        tools.tool_read_file({"path": str(sandbox)})
    assert ei.value.code == "is_dir"


# ---------------------------------------------------------------------------
# list_dir
# ---------------------------------------------------------------------------

def test_list_dir_basic(sandbox):
    (sandbox / "b.txt").write_text("x")
    (sandbox / "sub").mkdir()
    out = tools.tool_list_dir({"path": str(sandbox)})
    assert "b.txt" in out and "sub" in out
    assert "DIR" in out and "FILE" in out


def test_list_dir_empty(sandbox):
    assert tools.tool_list_dir({"path": str(sandbox)}) == "(empty directory)"


def test_list_dir_outside(sandbox):
    from server import security
    with pytest.raises(security.SecurityError):
        tools.tool_list_dir({"path": r"C:\Windows"})


# ---------------------------------------------------------------------------
# write_file
# ---------------------------------------------------------------------------

def test_write_file_creates(sandbox):
    p = sandbox / "new.txt"
    msg = tools.tool_write_file({"path": str(p), "content": "第一次"})
    assert p.read_text(encoding="utf-8") == "第一次"
    assert "written" in msg


def test_write_file_overwrite_trashes(sandbox):
    p = sandbox / "w.txt"
    p.write_text("旧内容", encoding="utf-8")
    tools.tool_write_file({"path": str(p), "content": "新内容"})
    assert p.read_text(encoding="utf-8") == "新内容"
    trash = sandbox / ".trash"
    assert trash.exists()
    backups = list(trash.iterdir())
    assert len(backups) == 1
    assert backups[0].read_text(encoding="utf-8") == "旧内容"


def test_write_file_double_overwrite_keeps_both_backups(sandbox):
    """连环覆盖：两份历史都要在 .trash 里（RFC 自检 #4）。"""
    p = sandbox / "w2.txt"
    p.write_text("v1", encoding="utf-8")
    tools.tool_write_file({"path": str(p), "content": "v2"})
    tools.tool_write_file({"path": str(p), "content": "v3"})
    assert p.read_text(encoding="utf-8") == "v3"
    contents = sorted(b.read_text(encoding="utf-8") for b in (sandbox / ".trash").iterdir())
    assert contents == ["v1", "v2"]


def test_write_file_trash_write_rejected(sandbox):
    """.trash 自身不可写（防自毁备份）。"""
    from server import security
    trash_file = sandbox / ".trash" / "x.txt"
    # 先正常建一个 .trash
    p = sandbox / "seed.txt"
    p.write_text("s", encoding="utf-8")
    tools.tool_write_file({"path": str(p), "content": "s2"})
    with pytest.raises(tools.ToolError) as ei:
        tools.tool_write_file({"path": str(trash_file), "content": "evil"})
    assert ei.value.code == "invalid_args"


def test_write_file_sandbox_root_rejected(sandbox):
    with pytest.raises(tools.ToolError) as ei:
        tools.tool_write_file({"path": str(sandbox), "content": "x"})
    assert ei.value.code == "invalid_args"


def test_write_file_outside(sandbox):
    from server import security
    with pytest.raises(security.SecurityError):
        tools.tool_write_file({"path": r"C:\Users\pwned.txt", "content": "x"})


def test_write_file_no_content(sandbox):
    with pytest.raises(tools.ToolError) as ei:
        tools.tool_write_file({"path": str(sandbox / "x.txt")})
    assert ei.value.code == "invalid_args"


def test_write_file_traversal_escape(sandbox):
    from server import security
    evil = str(sandbox / ".." / "escape.txt")
    with pytest.raises(security.SecurityError):
        tools.tool_write_file({"path": evil, "content": "x"})


# ---------------------------------------------------------------------------
# run_cmd
# ---------------------------------------------------------------------------

def test_run_cmd_echo(sandbox):
    out = tools.tool_run_cmd({"cmd": "echo hello-bridge"})
    assert "hello-bridge" in out


def test_run_cmd_git_version(sandbox):
    out = tools.tool_run_cmd({"cmd": "git --version"})
    assert "git version" in out.lower()


def test_run_cmd_forbidden_rm(sandbox):
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_run_cmd({"cmd": "git status && rm -rf /"})
    assert ei.value.code == "cmd_not_allowed"


def test_run_cmd_forbidden_pipe(sandbox):
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_run_cmd({"cmd": "dir | findstr x"})
    assert ei.value.code == "cmd_not_allowed"


def test_run_cmd_forbidden_percent(sandbox):
    """环境变量展开 %PATH% 必须拒绝（Windows cmd 注入）。"""
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_run_cmd({"cmd": "echo %PATH%"})
    assert ei.value.code == "cmd_not_allowed"


def test_run_cmd_forbidden_caret(sandbox):
    from server import security
    with pytest.raises(security.SecurityError):
        tools.tool_run_cmd({"cmd": "echo a^&b"})


def test_run_cmd_forbidden_powershell(sandbox):
    """白名单命令嵌套调用 powershell 必须被违禁子串拦住。"""
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_run_cmd({"cmd": "python -c \"import os; os.system('powershell -c evil')\""})
    assert ei.value.code == "cmd_not_allowed"


def test_run_cmd_forbidden_cmd_nested(sandbox):
    from server import security
    with pytest.raises(security.SecurityError):
        tools.tool_run_cmd({"cmd": "python -m http.server & cmd /c del C:\\x"})


def test_run_cmd_not_in_allowlist(sandbox):
    from server import security
    with pytest.raises(security.SecurityError) as ei:
        tools.tool_run_cmd({"cmd": "notepad"})
    assert ei.value.code == "cmd_not_allowed"


def test_run_cmd_prefix_boundary(sandbox):
    """gitx 不得因前缀匹配放行。"""
    from server import security
    with pytest.raises(security.SecurityError):
        tools.tool_run_cmd({"cmd": "gitx --version"})


def test_run_cmd_git_exe_suffix_allowed(sandbox):
    """git.exe 这种带后缀的合法形式应放行。"""
    out = tools.tool_run_cmd({"cmd": "git.exe --version"})
    assert "git version" in out.lower()


def test_run_cmd_need_confirm_git_push(sandbox):
    with pytest.raises(tools._NeedsConfirm):
        tools.tool_run_cmd({"cmd": "git push origin main"})


def test_run_cmd_need_confirm_confirmed_runs(sandbox):
    out = tools.tool_run_cmd({"cmd": "git push origin main", "_confirmed": True}, _confirmed=True)
    assert "exit" in out


def test_run_cmd_empty(sandbox):
    with pytest.raises(tools.ToolError) as ei:
        tools.tool_run_cmd({"cmd": ""})
    assert ei.value.code == "invalid_args"
