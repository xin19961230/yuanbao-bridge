"""工具实现（RFC v2 §2.3）+ run_cmd argv 引擎（P0-1 修复）。

引擎五条硬规则：
  1) shell=False，绝无 shell 解释
  2) shutil.which 解析，仅 .exe（.cmd/.bat/.com 垫片拒绝）
  3) 模式表三档：auto / confirm / deny；表外子命令一律 deny
  4) 严格分词（security.tokenize_cmd）；原始串元字符黑名单为纵深防御
  5) 超时 taskkill /T /F 清进程树
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
from pathlib import Path

from . import config, security
from .security import SecurityError


class ToolError(Exception):
    """工具执行失败（业务态 → 200 + ok:false）。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class NeedsConfirm(Exception):
    """该命令需浏览器侧确认。confirm_question 含完整 argv。"""

    def __init__(self, cmd: str):
        super().__init__(cmd)
        self.cmd = cmd


# ===========================================================================
# 文件工具
# ===========================================================================

def tool_read_file(args: dict) -> str:
    p = security.validate_path(args.get("path", ""))
    if not p.exists():
        raise ToolError("not_found", f"file not found: {p.name}")
    if p.is_dir():
        raise ToolError("is_dir", "path is a directory, use list_dir")
    if p.stat().st_size > config.READ_MAX_BYTES:
        raise ToolError("too_large", f"file exceeds read limit ({config.READ_MAX_BYTES} bytes)")
    try:
        data = p.read_bytes()
    except OSError as e:
        raise ToolError("io_error", f"cannot read file ({type(e).__name__})")
    if b"\x00" in data[:4096]:
        hex_preview = data[: config.BINARY_HEX_PREVIEW].hex()
        return f"[binary file: {len(data)} bytes, first {len(hex_preview)//2} bytes hex: {hex_preview}]"
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        try:
            text = data.decode("gbk")
        except UnicodeDecodeError:
            return f"[undecodable file: {len(data)} bytes]"
    if len(text.encode("utf-8")) > config.RESULT_MAX_BYTES:
        return text[: config.RESULT_MAX_BYTES] + "\n[...truncated...]"
    return text


def tool_list_dir(args: dict) -> str:
    p = security.validate_path(args.get("path", ""))
    if not p.exists():
        raise ToolError("not_found", "directory not found")
    if not p.is_dir():
        raise ToolError("not_dir", "path is a file, use read_file")
    lines = []
    try:
        children = sorted(p.iterdir(), key=lambda c: (c.is_file(), c.name.lower()))
    except OSError as e:
        raise ToolError("io_error", f"cannot list ({type(e).__name__})")
    for c in children:
        try:
            st = c.stat()
            lines.append(f"{'DIR ' if c.is_dir() else 'FILE'} {st.st_size:>10} {c.name}")
        except OSError:
            lines.append(f"????          {c.name} (stat failed)")
    if len(lines) > config.LIST_MAX_ENTRIES:
        total = len(lines)
        lines = lines[: config.LIST_MAX_ENTRIES]
        lines.append(f"[...{total - config.LIST_MAX_ENTRIES} more entries truncated...]")
    return "\n".join(lines) if lines else "(empty directory)"


def _trash_backup(target: Path) -> Path | None:
    """RFC §3.2：copy2 → fsync → 才允许写目标。时间戳+纳秒命名。"""
    if not target.exists():
        return None
    root = None
    for r in config.SANDBOX_ROOTS:
        if r == target or r in target.parents:
            root = r
            break
    if root is None:
        return None
    trash = root / config.TRASH_DIR_NAME
    trash.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    backup = trash / f"{stamp}-{time.monotonic_ns()}-{target.name}"
    shutil.copy2(target, backup)
    # fsync 备份内容（确保先于目标写入落盘）
    with open(backup, "rb+") as f:
        os.fsync(f.fileno())
    return backup


def tool_write_file(args: dict) -> str:
    content = args.get("content")
    if not isinstance(content, str):
        raise ToolError("invalid_args", "content must be a string")
    if len(content.encode("utf-8")) > config.WRITE_MAX_BYTES:
        raise ToolError("too_large", f"content exceeds write limit ({config.WRITE_MAX_BYTES} bytes)")
    p = security.validate_path_for_create(args.get("path", ""))
    if security.is_sandbox_root(p):
        raise ToolError("invalid_args", "refusing to overwrite a sandbox root")
    if security.is_trash_path(p):
        raise ToolError("invalid_args", "refusing to write inside the backup area")
    if p.exists() and p.is_dir():
        raise ToolError("is_dir", "path is an existing directory")
    backup = _trash_backup(p)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.parent / (p.name + ".ybtmp")
        with open(tmp, "w", encoding="utf-8", newline="") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, p)     # 原子替换
    except OSError as e:
        raise ToolError("io_error", f"cannot write file ({type(e).__name__})")
    msg = f"written: {p.name} ({len(content.encode('utf-8'))} bytes)"
    if backup:
        msg += " [previous version backed up]"
    return msg


# ===========================================================================
# run_cmd argv 引擎（RFC §2.3）
# ===========================================================================

def _resolve_program(program: str) -> str:
    """shutil.which 解析；仅 .exe。.cmd/.bat/.com → 拒。"""
    resolved = shutil.which(program)
    if not resolved:
        raise SecurityError("cmd_not_allowed", f"program '{program}' not found", 403)
    if not resolved.lower().endswith(".exe"):
        raise SecurityError("cmd_not_allowed", "script wrappers (.cmd/.bat/.com) not allowed", 403)
    return resolved


def _classify(program: str, rest: list[str]) -> str:
    """按模式表分类 → 'auto' | 'confirm' | 'deny'（默认拒绝）。"""
    pat = config.CMD_PATTERNS.get(program)
    if pat is None:
        return "deny"

    if program in ("findstr", "where"):
        if program == "findstr":
            for a in rest:
                if a.lower().startswith(config.FINDSTR_DENY_ARG_PREFIXES):
                    return "deny"
        else:  # where
            for a in rest:
                if a.lower().startswith(config.WHERE_DENY_ARG_PREFIXES):
                    return "deny"
        return "auto"

    fa = (rest[0] if rest else "").lower()

    def match(entries: tuple[str, ...]) -> bool:
        for d in entries:
            dl = d.lower()
            if fa == dl:
                return True
            if dl.startswith("-") and fa.startswith(dl):
                return True
        return False

    if program in config.SCRIPT_RUNNERS:
        if match(pat["auto"]):
            return "auto"
        if match(pat["deny"]):
            return "deny"
        if fa and not fa.startswith("-"):
            try:
                security.validate_path(rest[0])
                return "confirm"
            except SecurityError:
                return "deny"
        return "deny"

    if match(pat["auto"]):
        return "auto"
    if match(pat["confirm"]):
        return "confirm"
    if match(pat["deny"]):
        return "deny"
    return "deny"


def _kill_tree(pid: int) -> None:
    """P2-3：超时杀整棵进程树（服务端内部直调，不经白名单）。"""
    try:
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True, timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        pass


def _git_flag_dangerous(lower_arg: str) -> bool:
    """P0-1：双向前缀闭合判定，堵长选项缩写（--upl / --upload-pa）。
    P1：短选项簇解析，堵 -F<path> / -aF<path> / -c<cfg> 附着式写法。"""
    opt = lower_arg.split("=", 1)[0]
    # 附着式短选项簇（单横线且长度>2）——按 git 短选项语义逐字母扫描
    if opt.startswith("-") and not opt.startswith("--") and len(opt) > 2:
        for ch in opt[1:]:
            if ch in config.GIT_DANGEROUS_SHORT_LETTERS:
                return True
            if ch in config.GIT_SHORT_VALUE_LETTERS:
                break   # 后续字符属于该选项的值，不再当 flag 解析
    for e in config.GIT_DENY_ARG_EXACT:
        if lower_arg == e or opt == e:
            return True
    for d in config.GIT_DENY_ARG_PREFIXES:
        if opt == d:
            return True
        if len(opt) >= 4 and d.startswith(opt):   # git 接受无歧义前缀缩写
            return True
        if opt.startswith(d):                     # --flag=value 形式
            return True
    return False


def _pick_cwd() -> str:
    for r in config.SANDBOX_ROOTS:
        if Path(r).is_dir():
            return str(r)
    return os.getcwd()


_FINDSTR_SWITCH_RE = re.compile(r"^/[A-Za-z]")


def _is_findstr_switch(a: str) -> bool:
    """仅把 '/字母' 视为开关；'//server/share' 这类 UNC 前斜杠形式必须当路径校验。"""
    return bool(_FINDSTR_SWITCH_RE.match(a)) and not a.startswith("//")


def tool_run_cmd(args: dict, _confirmed: bool = False) -> str:
    cmd = args.get("cmd", "")
    if not isinstance(cmd, str) or not cmd.strip():
        raise ToolError("invalid_args", "cmd must be a non-empty string")

    # 纵深防御：原始串元字符黑名单（主防线是 argv 模式表）
    for ch in config.CMD_FORBIDDEN_CHARS:
        if ch in cmd:
            raise SecurityError(
                "cmd_not_allowed",
                f"command rejected: character '{ch}' not allowed",
                403,
            )

    argv = security.tokenize_cmd(cmd)   # 严格分词，违规引号 → 403
    program = argv[0].lower()
    program_key = program[:-4] if program.endswith(".exe") else program
    rest = argv[1:]

    exe = _resolve_program(program)
    verdict = _classify(program_key, rest)

    # git 危险 flag 面（任意参数位置；双向前缀闭合防缩写绕过，P0-1）
    if program_key == "git":
        for a in rest:
            la = a.lower()
            if _git_flag_dangerous(la):
                security.audit("cmd_denied", program=program_key, verdict="flag", args=cmd)
                raise SecurityError("cmd_not_allowed", "dangerous git flag not allowed", 403)
        # 破坏性操作：stash drop/clear、branch -D（数据丢失）
        if rest and rest[0].lower() == "stash":
            for a in rest[1:]:
                if a.lower() in config.GIT_DESTRUCTIVE_STASH:
                    security.audit("cmd_denied", program=program_key, verdict="destructive", args=cmd)
                    raise SecurityError("cmd_not_allowed", "destructive git operation not allowed", 403)
        if rest and rest[0].lower() == "branch":
            for a in rest[1:]:
                if a in config.GIT_BRANCH_FORCE_DELETE:
                    security.audit("cmd_denied", program=program_key, verdict="destructive", args=cmd)
                    raise SecurityError("cmd_not_allowed", "force branch delete not allowed", 403)
    if verdict == "deny":
        security.audit("cmd_denied", program=program_key, verdict=verdict, args=cmd)
        raise SecurityError(
            "cmd_not_allowed",
            f"command form not allowed for '{program_key}'",
            403,
        )

    # pip 的危险参数可出现在子命令之后（任意位置扫描）
    if program_key == "pip":
        for a in rest:
            la = a.lower()
            if la in ("-r",) or la.startswith(("--path", "--target", "--requirement")):
                security.audit("cmd_denied", program=program_key, verdict="flag", args=cmd)
                raise SecurityError("cmd_not_allowed", "dangerous pip flag not allowed", 403)

    # findstr 的路径参数必须落在沙箱内（P0-3：含相对路径与 ..\ 穿越）
    if program_key == "findstr":
        cwd_for_check = _pick_cwd()
        for a in rest[1:]:
            if _is_findstr_switch(a):
                continue
            candidate = os.path.realpath(os.path.join(cwd_for_check, a))
            if not security._within_roots(candidate):
                raise SecurityError(
                    "path_outside_sandbox",
                    "findstr path is outside the allowed sandbox",
                    403,
                )

    if verdict == "confirm" and not _confirmed:
        security.audit("cmd_need_confirm", program=program_key, args=cmd)
        raise NeedsConfirm(cmd)

    cwd = _pick_cwd()
    security.audit("cmd_exec", program=program_key, verdict=verdict, confirmed=_confirmed, args=cmd)
    timeout = config.CMD_TIMEOUT_SECONDS
    # P0-4/P1-1：阻断 git 向上发现父仓库（沙箱外读写）
    env = os.environ.copy()
    env["GIT_CEILING_DIRECTORIES"] = os.pathsep.join(
        str(Path(r).parent) for r in config.SANDBOX_ROOTS
    )
    env["GIT_EDITOR"] = "true"   # 交互编辑器快速失败，避免挂起到超时
    env["GIT_PAGER"] = "cat"     # 禁用分页器
    try:
        proc = subprocess.Popen(          # shell=False —— 硬规则 1
            [exe, *rest],
            stdin=subprocess.DEVNULL,     # 防 findstr/python 无输入时挂起
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=cwd,
            env=env,
        )
        out_b, err_b = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_tree(proc.pid)
        raise ToolError("timeout", f"command timed out after {timeout}s (process tree killed)")
    except OSError as e:
        raise ToolError("exec_error", f"cannot spawn command ({type(e).__name__})")

    out = (out_b or b"").decode("utf-8", errors="replace")
    err = (err_b or b"").decode("utf-8", errors="replace")
    combined = (out + ("\n[stderr]\n" + err if err.strip() else "")).strip()
    if len(combined) > config.CMD_OUTPUT_MAX_CHARS:
        combined = combined[: config.CMD_OUTPUT_MAX_CHARS] + "\n[...truncated...]"
    return f"[exit {proc.returncode}]\n{combined or '(no output)'}"


# ===========================================================================
# 注册表
# ===========================================================================

TOOLS: dict[str, dict] = {
    "read_file": {"fn": tool_read_file, "needs_write": False,
                  "desc": "Read a text file (<=1MB). args: {path}"},
    "list_dir": {"fn": tool_list_dir, "needs_write": False,
                 "desc": "List directory entries. args: {path}"},
    "write_file": {"fn": tool_write_file, "needs_write": True,
                   "desc": "Write text file; old version auto-backed-up. args: {path, content}"},
    "run_cmd": {"fn": tool_run_cmd, "needs_write": True,
                "desc": "Run an allow-listed command (argv engine). args: {cmd}"},
}
