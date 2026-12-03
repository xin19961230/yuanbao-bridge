"""flag 面加固测试：git 危险参数（任意位置）、.git 目录保护。"""
from __future__ import annotations

import shutil

import pytest

from server import security, tools
from server.tools import ToolError


def _have(prog: str) -> bool:
    p = shutil.which(prog)
    return bool(p and p.lower().endswith(".exe"))


class TestGitDangerousFlags:
    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    @pytest.mark.parametrize("cmd", [
        "git fetch --upload-pack=C:\\evil.exe",
        "git status --output=C:\\Windows\\temp\\x.txt",
        "git diff --output=x.txt",                       # 任意路径写
        "git log --output=x.txt",
        "git show --ext-diff HEAD",
        "git log --textconv -p",
        "git status -c core.pager=calc",                 # -c 出现在任意位置
    ])
    def test_dangerous_flag_denied(self, cmd):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": cmd})
        assert ei.value.code == "cmd_not_allowed"

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_commit_message_containing_flag_text_ok(self, sandbox):
        """提交信息里出现 '-c' 字样（作为值的一部分）不应误伤。"""
        out = tools.tool_run_cmd({"cmd": 'git commit -m "fix -c handling docs"'})
        assert "exit" in out   # 无仓库 → 非零退出，但引擎放行


class TestWhereRecursion:
    def test_where_recursive_denied(self):
        if not shutil.which("where"):
            pytest.skip("where not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": "where /r C:\\Windows *.ini"})

    def test_where_plain_ok(self):
        if not shutil.which("where"):
            pytest.skip("where not installed")
        out = tools.tool_run_cmd({"cmd": "where git"})
        assert "exit" in out


class TestGitDestructive:
    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    @pytest.mark.parametrize("cmd", [
        "git stash drop",
        "git stash clear",
        "git branch -D feature",
    ])
    def test_destructive_denied(self, cmd):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": cmd})
        assert ei.value.code == "cmd_not_allowed"

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_soft_branch_delete_allowed(self):
        out = tools.tool_run_cmd({"cmd": "git branch -d tmp"})
        assert "exit" in out   # 无仓库 → 非零退出，但引擎放行


class TestGitDirProtection:
    def test_write_into_git_hooks_rejected(self, sandbox):
        """write→run 绕过确认的堵口：.git/hooks 不可写。"""
        hooks = sandbox / ".git" / "hooks"
        with pytest.raises(security.SecurityError):
            tools.tool_write_file({"path": str(hooks / "pre-commit"), "content": "evil"})

    def test_write_git_config_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            tools.tool_write_file({"path": str(sandbox / ".git" / "config"), "content": "x"})

    def test_read_git_config_rejected(self, sandbox):
        """防凭据(remote URL)外带。"""
        with pytest.raises(security.SecurityError):
            tools.tool_read_file({"path": str(sandbox / ".git" / "config")})

    def test_list_git_dir_rejected(self, sandbox):
        with pytest.raises(security.SecurityError):
            tools.tool_list_dir({"path": str(sandbox / ".git")})

    def test_gitignore_still_ok(self, sandbox):
        """普通文件（.gitignore）不受 .git 组件规则影响。"""
        p = sandbox / ".gitignore"
        tools.tool_write_file({"path": str(p), "content": "venv/\n"})
        assert p.read_text(encoding="utf-8") == "venv/\n"

    def test_git_component_case_insensitive(self, sandbox):
        with pytest.raises(security.SecurityError):
            tools.tool_write_file({"path": str(sandbox / ".GIT" / "config"), "content": "x"})
