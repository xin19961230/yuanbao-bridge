"""工具注册表与实现（MVP 四件套）。

每个工具：name -> (fn, needs_write, description)
工具错误一律以 ToolError 抛出 → app 层转成 {"ok": false, "error": ...}（业务态，非 5xx）。
"""
from __future__ import annotations

import subprocess
from pathlib import Path

from . import config, security


class ToolError(Exception):
    """工具执行失败（业务态）。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------------------
# read_file
# ---------------------------------------------------------------------------

def tool_read_file(args: dict) -> str:
    path = security.validate_path(args.get("path", ""))
    p = Path(path)
    if not p.exists():
        raise ToolError("not_found", f"file not found: {p.name}")
    if p.is_dir():
        raise ToolError("is_dir", "path is a directory, use list_dir")
    if p.stat().st_size > config.READ_MAX_BYTES:
        raise ToolError(
            "too_large",
            f"file exceeds read limit ({config.READ_MAX_BYTES} bytes)",
        )
    try:
        data = p.read_bytes()
    except OSError as e:
        raise ToolError("io_error", f"cannot read file: {type(e).__name__}")
    # 二进制检测：含 NUL 或大量不可打印字符 → 摘要而非全文
    if b"\x00" in data[:4096]:
        return f"[binary file, {len(data)} bytes, base64 omitted for brevity]"
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        try:
            text = data.decode("gbk")
        except UnicodeDecodeError:
            return f"[undecodable file, {len(data)} bytes]"
    if len(text.encode("utf-8")) > config.RESULT_MAX_BYTES:
        return text[: config.RESULT_MAX_BYTES] + "\n[...truncated...]"
    return text


# ---------------------------------------------------------------------------
# list_dir
# ---------------------------------------------------------------------------

def tool_list_dir(args: dict) -> str:
    path = security.validate_path(args.get("path", ""))
    p = Path(path)
    if not p.exists():
        raise ToolError("not_found", "directory not found")
    if not p.is_dir():
        raise ToolError("not_dir", "path is a file, use read_file")
    entries = []
    try:
        children = sorted(p.iterdir(), key=lambda c: (c.is_file(), c.name.lower()))
    except OSError as e:
        raise ToolError("io_error", f"cannot list: {type(e).__name__}")
    for c in children:
        try:
            st = c.stat()
            entries.append(
                f"{'DIR ' if c.is_dir() else 'FILE'} {st.st_size:>10} {c.name}"
            )
        except OSError:
            entries.append(f"????          {c.name} (stat failed)")
    if not entries:
        return "(empty directory)"
    return "\n".join(entries)


# ---------------------------------------------------------------------------
# write_file（覆盖前 .trash 备份）
# ---------------------------------------------------------------------------

def _trash_backup(target: Path) -> Path | None:
    """覆盖/创建前把旧文件备份进沙箱根下的 .trash/。"""
    if not target.exists():
        return None
    root = _find_sandbox_root_for(target)
    if root is None:
        return None
    trash = root / config.TRASH_DIR_NAME
    trash.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    # 连环覆盖也丢不了：文件名加纳秒级后缀
    backup = trash / f"{stamp}-{time.monotonic_ns()}-{target.name}"
    import shutil
    shutil.copy2(target, backup)
    return backup


def _find_sandbox_root_for(p: Path) -> Path | None:
    for root in config.SANDBOX_ROOTS:
        if root == p or root in p.parents:
            return root
    return None


def tool_write_file(args: dict) -> str:
    path = security.validate_path(args.get("path", ""))
    content = args.get("content")
    if not isinstance(content, str):
        raise ToolError("invalid_args", "content must be a string")
    p = Path(path)
    if security.is_sandbox_root(p):
        raise ToolError("invalid_args", "refusing to overwrite a sandbox root")
    # .trash 自身不可作为写入目标（防自我覆盖）
    for root in config.SANDBOX_ROOTS:
        trash = root / config.TRASH_DIR_NAME
        if trash == p or trash in p.parents:
            raise ToolError("invalid_args", "refusing to write inside .trash")
    backup = _trash_backup(p)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
    except OSError as e:
        raise ToolError("io_error", f"cannot write file: {type(e).__name__}")
    msg = f"written: {p} ({len(content.encode('utf-8'))} bytes)"
    if backup:
        msg += f" [previous version backed up to {backup}]"
    return msg


# ---------------------------------------------------------------------------
# run_cmd
# ---------------------------------------------------------------------------

def tool_run_cmd(args: dict, _confirmed: bool = False) -> str:
    cmd = args.get("cmd", "")
    if not isinstance(cmd, str) or not cmd.strip():
        raise ToolError("invalid_args", "cmd must be a non-empty string")
    security.validate_cmd(cmd)   # 三层防御，违禁即 SecurityError(403)
    if not _confirmed and security.cmd_needs_confirm(cmd):
        # 由 app 层接手 need_confirm 流程
        raise _NeedsConfirm(cmd)
    timeout = config.CMD_TIMEOUT_SECONDS
    try:
        proc = subprocess.run(
            cmd,
            shell=True,           # Windows 下走 cmd /c；元字符已被黑名单拒绝
            capture_output=True,
            timeout=timeout,
            cwd=str(_default_cwd()),
        )
    except subprocess.TimeoutExpired:
        raise ToolError("timeout", f"command timed out after {timeout}s")
    except OSError as e:
        raise ToolError("exec_error", f"cannot spawn command: {type(e).__name__}")
    out = (proc.stdout or b"").decode("utf-8", errors="replace")
    err = (proc.stderr or b"").decode("utf-8", errors="replace")
    combined = (out + ("\n[stderr]\n" + err if err else "")).strip()
    if len(combined) > config.CMD_OUTPUT_MAX_CHARS:
        combined = combined[: config.CMD_OUTPUT_MAX_CHARS] + "\n[...truncated...]"
    return f"[exit {proc.returncode}]\n{combined or '(no output)'}"


def _default_cwd() -> Path:
    return config.SANDBOX_ROOTS[0] if config.SANDBOX_ROOTS else Path.cwd()


class _NeedsConfirm(Exception):
    """内部信号：该命令需要浏览器侧确认。"""

    def __init__(self, cmd: str):
        super().__init__(cmd)
        self.cmd = cmd


# ---------------------------------------------------------------------------
# 注册表
# ---------------------------------------------------------------------------

TOOLS: dict[str, dict] = {
    "read_file": {"fn": tool_read_file, "needs_write": False,
                  "desc": "Read a UTF-8/GBK text file (<=1MB). args: {path}"},
    "list_dir": {"fn": tool_list_dir, "needs_write": False,
                 "desc": "List directory entries. args: {path}"},
    "write_file": {"fn": tool_write_file, "needs_write": True,
                   "desc": "Write text file; previous version backed up to .trash. args: {path, content}"},
    "run_cmd": {"fn": tool_run_cmd, "needs_write": True,
                "desc": "Run allow-listed command. args: {cmd}"},
}


import time  # noqa: E402  (_trash_backup 使用)
