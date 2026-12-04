"""安全层（RFC v2 §2.2/§3.2/§3.3）：

- 路径沙箱 recipe（预检 → realpath → commonpath，写死，不得自由发挥）
- Bridge Token / Host 校验（替代已废除的 Origin 校验）
- confirm token（内存、一次性、args_hash 绑定）
- 熔断
- 审计日志（沙箱外滚动文件，允许与拒绝都记）
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import time
import uuid
from logging.handlers import RotatingFileHandler
from pathlib import Path, PureWindowsPath

from . import config


class SecurityError(Exception):
    """安全拒绝。message 面向模型可读，绝不回显沙箱根（P2-5）。"""

    def __init__(self, code: str, message: str, status: int = 403):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


# ===========================================================================
# 路径沙箱（RFC §3.2 recipe —— 逐条实现，勿改语义）
# ===========================================================================

_TRAILING_DOTSPACE_RE = re.compile(r"[. ]$")


def _preflight(raw: str) -> None:
    """原始字符串预检：命中任一形态 → 403 invalid_path。"""
    if not raw or not isinstance(raw, str):
        raise SecurityError("invalid_path", "path must be a non-empty string", 400)
    # 1. 设备命名空间 / UNC
    if raw.startswith("\\\\?\\") or raw.startswith("\\\\.\\") or raw.startswith("\\\\") or raw.startswith("//"):
        raise SecurityError("invalid_path", "path form not allowed", 403)
    # 2. 必须严格绝对路径（拒绝 drive-relative "D:xxx" 与纯相对）
    if not PureWindowsPath(raw).is_absolute():
        raise SecurityError("invalid_path", "absolute path required", 400)
    # 3. ADS：第二个冒号
    if raw.count(":") > 1:
        raise SecurityError("invalid_path", "path form not allowed", 403)
    # 4. 任一组件尾点/尾空格（Win32 剥离 → 静默操作非预期文件）
    for part in re.split(r"[\\/]+", raw):
        if part and _TRAILING_DOTSPACE_RE.search(part):
            raise SecurityError("invalid_path", "path form not allowed", 403)
    # 5. 最终组件 NTFS 保留名
    final = re.split(r"[\\/]+", raw.rstrip("\\/"))[-1]
    stem = final.split(".")[0].upper()
    if stem in config.NTFS_RESERVED:
        raise SecurityError("invalid_path", "path form not allowed", 403)
    # 6. .git 目录保护：hooks/config 可被植入执行，文件工具一律不可触达
    for part in re.split(r"[\\/]+", raw):
        if part.lower() == ".git":
            raise SecurityError("invalid_path", "path form not allowed", 403)


def _has_git_component(path_str: str) -> bool:
    return any(part.lower() == ".git" for part in re.split(r"[\\/]+", path_str) if part)


def _within_roots(resolved: str) -> bool:
    for root in config.SANDBOX_ROOTS:
        root_r = os.path.realpath(str(root))
        try:
            if os.path.normcase(os.path.commonpath([root_r, resolved])) == os.path.normcase(root_r):
                return True
        except ValueError:
            continue
    return False


def validate_path(raw_path: str) -> Path:
    """RFC §3.2 recipe。返回 realpath 结果；后续 open 一律用它。"""
    _preflight(raw_path)
    try:
        resolved = os.path.realpath(raw_path)
    except (OSError, ValueError, RuntimeError) as e:
        raise SecurityError("invalid_path", f"unresolvable path ({type(e).__name__})", 403)
    # P0-2：realpath 之后再做 .git 组件判黑（堵 8.3 短名 GIT~1 绕过）
    if _has_git_component(resolved):
        raise SecurityError("invalid_path", "path form not allowed", 403)
    if not _within_roots(resolved):
        raise SecurityError("path_outside_sandbox", "path is outside the allowed sandbox", 403)
    return Path(resolved)


def validate_path_for_create(raw_path: str) -> Path:
    """write_file 目标可能尚不存在：对已存在前缀 realpath，父目录必须落在沙箱内。"""
    p = validate_path(raw_path)          # 先走完整 recipe（含对父链的 realpath）
    if not p.exists():
        parent = Path(os.path.realpath(p.parent))
        if _has_git_component(str(parent)):
            raise SecurityError("invalid_path", "path form not allowed", 403)
        if not _within_roots(str(parent)):
            raise SecurityError("path_outside_sandbox", "path is outside the allowed sandbox", 403)
    return p


def is_trash_path(resolved: Path) -> bool:
    for root in config.SANDBOX_ROOTS:
        trash = root / config.TRASH_DIR_NAME
        if resolved == trash or trash in resolved.parents:
            return True
    return False


def is_sandbox_root(resolved: Path) -> bool:
    return resolved in config.SANDBOX_ROOTS


# ===========================================================================
# Bridge Token + Host 校验（RFC §2.2，P0-2）
# ===========================================================================

def ensure_token() -> str:
    """首启生成 / 复用既有 token。存沙箱外 STATE_DIR。"""
    config.STATE_DIR.mkdir(parents=True, exist_ok=True)
    if config.TOKEN_FILE.exists():
        tok = config.TOKEN_FILE.read_text(encoding="utf-8").strip()
        if len(tok) >= 32:
            return tok
    tok = secrets.token_urlsafe(32)
    config.TOKEN_FILE.write_text(tok, encoding="utf-8")
    return tok


def check_token(provided: str | None, expected: str) -> None:
    if not provided or not secrets.compare_digest(provided, expected):
        raise SecurityError("token_invalid", "bridge token missing or invalid", 403)


def check_host(host: str | None) -> None:
    if host not in config.allowed_hosts():
        raise SecurityError("bad_host", "host header not allowed", 403)


# ===========================================================================
# confirm token（RFC §3.3）
# ===========================================================================

_CONFIRM_TOKENS: dict[str, tuple[float, str]] = {}


def make_confirm_token(args_hash: str) -> str:
    token = uuid.uuid4().hex + secrets.token_hex(8)
    now = time.time()
    for k in [k for k, (exp, _) in _CONFIRM_TOKENS.items() if exp < now]:
        _CONFIRM_TOKENS.pop(k, None)
    _CONFIRM_TOKENS[token] = (now + config.CONFIRM_TOKEN_TTL_SECONDS, args_hash)
    return token


def consume_confirm_token(token: str, args_hash: str) -> bool:
    item = _CONFIRM_TOKENS.pop(token, None)
    if item is None:
        return False
    expire_ts, bound_hash = item
    if time.time() > expire_ts:
        return False
    return secrets.compare_digest(bound_hash, args_hash)


def hash_args(tool: str, args: dict) -> str:
    payload = json.dumps({"t": tool, "a": args}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


# ===========================================================================
# 熔断（RFC §2.2）
# ===========================================================================

_EXEC_COUNTS: dict[str, list[float]] = {}


def check_loop_breaker(session_id: str) -> None:
    now = time.time()
    window = config.LOOP_WINDOW_SECONDS
    max_depth = config.MAX_LOOP_DEPTH
    hist = _EXEC_COUNTS.get(session_id) or []
    hist = [t for t in hist if t > now - window]
    if len(hist) >= max_depth:
        raise SecurityError(
            "loop_depth_exceeded",
            f"tool-call loop depth exceeded ({max_depth} in {window}s); stopping",
            429,
        )
    hist.append(now)
    _EXEC_COUNTS[session_id] = hist


def reset_loop_breaker(session_id: str) -> None:
    _EXEC_COUNTS.pop(session_id, None)


# ===========================================================================
# 审计日志（RFC §3.5，P1-6）
# ===========================================================================

_audit_logger: logging.Logger | None = None


def audit_logger() -> logging.Logger:
    global _audit_logger
    if _audit_logger is None:
        config.STATE_DIR.mkdir(parents=True, exist_ok=True)
        lg = logging.getLogger("yuanbao-bridge.audit")
        lg.setLevel(logging.INFO)
        lg.propagate = False
        if not lg.handlers:
            h = RotatingFileHandler(
                config.AUDIT_FILE,
                maxBytes=config.AUDIT_MAX_BYTES,
                backupCount=config.AUDIT_BACKUP_COUNT,
                encoding="utf-8",
            )
            h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
            lg.addHandler(h)
        _audit_logger = lg
    return _audit_logger


def audit(event: str, **fields) -> None:
    """结构化审计行。fields 转义控制字符（防换行注入伪造）并截断防膨胀。"""
    def _clean(v) -> str:
        return str(v).replace("\r", "\\r").replace("\n", "\\n").replace("\t", "\\t")

    parts = []
    for k, v in fields.items():
        s = _clean(v)
        limit = 500 if k == "args" else 200
        if len(s) > limit:
            s = s[:limit] + "..."
        parts.append(f"{k}={s}")
    audit_logger().info("%s %s", event, " ".join(parts))


# ===========================================================================
# run_cmd 分词器（RFC §2.3 规则 4 —— 严格分词，无 shell）
# ===========================================================================

def tokenize_cmd(cmd: str) -> list[str]:
    """空白分词 + 双引号包裹。违规引号形态 → SecurityError。

    拒绝：单引号、转义引号 \\"、闭合引号后紧跟非空白、引号尾随反斜杠。
    """
    tokens: list[str] = []
    i, n = 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if ch.isspace():
            i += 1
            continue
        if ch == '"':
            # 双引号包裹 token
            j = i + 1
            buf: list[str] = []
            closed = False
            while j < n:
                c = cmd[j]
                if c == '"':
                    if j + 1 < n and not cmd[j + 1].isspace():
                        raise SecurityError("cmd_not_allowed", "quote must end a token", 403)
                    if buf and buf[-1].endswith("\\"):
                        raise SecurityError("cmd_not_allowed", "escaped quote not supported", 403)
                    closed = True
                    j += 1
                    break
                buf.append(c)
                j += 1
            if not closed:
                raise SecurityError("cmd_not_allowed", "unterminated quote", 403)
            tokens.append("".join(buf))
            i = j
        elif ch == "'":
            raise SecurityError("cmd_not_allowed", "single quotes not allowed", 403)
        else:
            j = i
            while j < n and not cmd[j].isspace():
                j += 1
            tokens.append(cmd[i:j])
            i = j
    if not tokens:
        raise SecurityError("invalid_args", "empty command", 400)
    return tokens
