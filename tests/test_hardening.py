"""flag 面加固测试：git 危险参数（任意位置）、.git 目录保护。"""
from __future__ import annotations

import shutil

import pytest

from server import config, security, tools
from server.tools import ToolError


def _have(prog: str) -> bool:
    p = shutil.which(prog)
    return bool(p and p.lower().endswith(".exe"))


class TestGitDangerousFlags:
    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    @pytest.mark.parametrize("cmd", [
        "git fetch --upload-pack=C:\\evil.exe",
        "git fetch --upload-p=C:\\evil.bat",     # P0-1：缩写绕过回归
        "git fetch --upload-pa=C:\\evil.bat",
        "git fetch --upl=C:\\evil.bat",
        "git diff --no-ind a.txt b.txt",         # P0-4：--no-index 缩写
        "git diff --no-index a b",
        "git status --output=C:\\Windows\\temp\\x.txt",
        "git diff --output=x.txt",
        "git log --output=x.txt",
        "git show --ext-diff HEAD",
        "git log --textconv -p",
        "git status -c core.pager=calc",
        "git push --exec=evil origin main",       # push 本就要确认，但 flag 先拒
        "git diff --outputfile=x",                # opt.startswith(deny) 分支
        "git commit -F C:\\outside\\msg.txt",      # 终验 P2：-F 读沙箱外文件
        "git commit --file=C:\\outside\\msg.txt",
        "git commit -FC:\\outside\\msg.txt",       # 终验 P1：附着式短选项
        "git commit --allow-empty -FC:\\outside\\token",
        "git commit -amfix -FC:\\outside\\x",
        "git commit -cuser.name=evil -m x",
        "git branch --edit-description",           # 编辑器交互挂起
    ])
    def test_dangerous_flag_denied(self, cmd):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": cmd})
        assert ei.value.code == "cmd_not_allowed"

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    @pytest.mark.parametrize("cmd", [
        "git fetch origin",
        "git add a.txt",
        "git commit -m msg",
        "git stash",
    ])
    def test_write_ops_need_confirm(self, cmd):
        with pytest.raises(tools.NeedsConfirm):
            tools.tool_run_cmd({"cmd": cmd})

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_attached_message_value_not_false_positive(self):
        """-mfix 的 fix 是消息值，不应被当作 -f 危险字母误杀（但仍属 commit 确认档）。"""
        with pytest.raises(tools.NeedsConfirm):
            tools.tool_run_cmd({"cmd": "git commit -mfix-msg"})
        out = tools.tool_run_cmd({"cmd": "git commit -mfix-msg"}, _confirmed=True)
        assert "exit" in out

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_commit_message_containing_flag_text_needs_confirm(self, sandbox):
        """提交信息含 '-c' 字样不再误判为危险 flag；但 commit 已降为确认档。"""
        with pytest.raises(tools.NeedsConfirm):
            tools.tool_run_cmd({"cmd": 'git commit -m "fix -c handling docs"'})
        out = tools.tool_run_cmd({"cmd": 'git commit -m "fix -c handling docs"'}, _confirmed=True)
        assert "exit" in out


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
        "git branch -d --force feature",   # -d --force 等价 -D
        "git branch -d -f feature",
    ])
    def test_destructive_denied(self, cmd):
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": cmd})
        assert ei.value.code == "cmd_not_allowed"

    @pytest.mark.skipif(not _have("git"), reason="git not installed")
    def test_soft_branch_delete_allowed(self):
        out = tools.tool_run_cmd({"cmd": "git branch -d tmp"})
        assert "exit" in out   # 无仓库 → 非零退出，但引擎放行


class TestPipFlags:
    def test_path_flag_denied(self):
        """终验 P2：pip list --path <沙箱外> 的轻度读边界。"""
        if not shutil.which("pip"):
            pytest.skip("pip not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": "pip list --path C:\\Windows"})
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": "pip show --target C:\\x pkg"})


class TestFindstrPathBoundary:
    """P0-3：findstr 相对路径穿越必须被拦。"""

    def test_relative_traversal_denied(self, sandbox, tmp_path):
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        outside = tmp_path / "outside"
        outside.mkdir()
        (outside / "secret.txt").write_text("TOPSECRET", encoding="utf-8")
        with pytest.raises(security.SecurityError) as ei:
            tools.tool_run_cmd({"cmd": "findstr TOPSECRET ..\\outside\\secret.txt"})
        assert ei.value.code == "path_outside_sandbox"

    def test_relative_inside_allowed(self, sandbox):
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        (sandbox / "t.txt").write_text("hello world\n", encoding="utf-8")
        out = tools.tool_run_cmd({"cmd": 'findstr hello t.txt'})
        assert "hello world" in out

    def test_dir_switch_denied(self, sandbox):
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": 'findstr /d:.. TOPSECRET x.txt'})

    def test_recursive_switch_denied(self, sandbox):
        """终验新 P0：/s 递归会跟随 junction/symlink 走出沙箱。"""
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": 'findstr /s TOPSECRET *'})
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": 'findstr /S /I TOPSECRET *'})

    def test_unc_forward_slash_treated_as_path(self, sandbox):
        """'//server/share' 不能被当成开关跳过。"""
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        with pytest.raises(security.SecurityError):
            tools.tool_run_cmd({"cmd": 'findstr TOPSECRET //server/share/secret.txt'})

    def test_no_file_arg_does_not_hang(self, sandbox):
        """无文件参数时 findstr 读 stdin；stdin=DEVNULL 保证快速返回。"""
        if not shutil.which("findstr"):
            pytest.skip("findstr not installed")
        import time
        t0 = time.monotonic()
        out = tools.tool_run_cmd({"cmd": "findstr hello"})
        assert time.monotonic() - t0 < 10
        assert "exit" in out


class TestGitShortNameBypass:
    """P0-2：8.3 短名（GIT~1）绕过 .git 保护。"""

    def test_short_name_git_rejected(self, sandbox):
        import ctypes
        gitdir = sandbox / ".git"
        gitdir.mkdir()
        buf = ctypes.create_unicode_buffer(512)
        rc = ctypes.windll.kernel32.GetShortPathNameW(str(gitdir), buf, 512)
        if rc == 0 or not buf.value:
            pytest.skip("8.3 short names not available on this volume")
        short = buf.value
        if short.lower().endswith("\\.git"):
            pytest.skip("volume keeps .git long name")
        with pytest.raises(security.SecurityError):
            security.validate_path(short + "\\config")

    def test_git_ceiling_blocks_parent_repo(self, tmp_path, monkeypatch):
        """P0-4/P1-1：git 不得向上发现沙箱外的父仓库。"""
        if not shutil.which("git"):
            pytest.skip("git not installed")
        import subprocess
        repo = tmp_path / "parentrepo"
        sub = repo / "sub"
        sub.mkdir(parents=True)
        subprocess.run(["git", "init"], cwd=repo, capture_output=True, check=True)
        monkeypatch.setattr(config, "SANDBOX_ROOTS", [sub.resolve()])
        out = tools.tool_run_cmd({"cmd": "git status"})
        assert "128" in out   # not a git repository（因为 ceiling 阻断了父仓库发现）


class TestAuditHardening:
    def test_newline_injection_escaped(self):
        security.audit("inj_test", args="line1\nFAKE-ENTRY 2026-01-01 root")
        for h in security.audit_logger().handlers:
            h.flush()
        content = config.AUDIT_FILE.read_text(encoding="utf-8")
        fake_lines = [ln for ln in content.splitlines() if ln.strip().startswith("FAKE-ENTRY")]
        assert fake_lines == []            # 不能变成独立日志行
        assert "\\nFAKE-ENTRY" in content   # 转义后保留在同一行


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
