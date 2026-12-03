"""安全层：路径沙箱校验、命令防御、confirm token、Origin 校验。

三层防御（RFC §3.5）：
  1) 前缀白名单 —— 第一个 token 必须命中
  2) 元字符黑名单 —— 出现 & | > < ` % ^ 换行 等即拒绝（防拼接/变量展开/转义）
  3) 违禁子串黑名单 —— 出现 rm/del/powershell/cmd/... 即硬拒绝

路径沙箱（RFC §3.2）：
  resolve 之后的绝对路径必须位于某个沙箱根之下。
  依赖 pathlib.resolve 处理 ..\ 穿越、符号链接、大小写与 8.3 短名
  （Windows 上 resolve 会展开符号链接与盘符映射）。
"""
from __future__ import annotations

import secrets
import time
import uuid
from pathlib import Path, PureWindowsPath

from . import config

_EXEC_COUNTS: dict[str, list[float]] = {}   # 简易熔断计数
_CONFIRM_TOKENS: dict[str, tuple[float, str]] = {}  # token -> (expire_ts, args_hash)


class SecurityError(Exception):
    """安全拒绝。message 面向模型可读，不泄漏本机路径结构。"""

    def __init__(self, code: str, message: str, status: int = 403):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


# ---------------------------------------------------------------------------
# 路径沙箱
# ---------------------------------------------------------------------------

def validate_path(raw_path: str) -> Path:
    """校验并规范化路径，返回 resolve 后的 Path。

    Raises SecurityError: path_outside_sandbox / invalid_path
    """
    if not raw_path or not isinstance(raw_path, str):
        raise SecurityError("invalid_path", "path must be a non-empty string", 400)

    # 拒绝 UNC（\\\\server\\share）与设备命名空间（\\\\.\\, \\\\?\\）
    if raw_path.startswith("\\\\") or raw_path.startswith("//"):
        raise SecurityError("invalid_path", "UNC/device paths are not allowed", 403)

    try:
        p = PureWindowsPath(raw_path)
        if p.drive in ("", None) and not p.is_absolute():
            # 相对路径 → 拒绝（要求绝对路径，避免 cwd 依赖）
            raise SecurityError("invalid_path", "absolute path required", 400)
        resolved = Path(raw_path).resolve(strict=False)
    except (OSError, ValueError, RuntimeError) as e:
        raise SecurityError("invalid_path", f"unresolvable path: {type(e).__name__}", 400)

    for root in config.SANDBOX_ROOTS:
        try:
            if root == resolved or root in resolved.parents:
                return resolved
        except OSError:
            continue
    raise SecurityError(
        "path_outside_sandbox",
        "path is outside the allowed sandbox roots",
        403,
    )


def is_sandbox_root(path: Path) -> bool:
    return path in config.SANDBOX_ROOTS


# ---------------------------------------------------------------------------
# run_cmd 防御
# ---------------------------------------------------------------------------

def validate_cmd(cmd: str) -> None:
    """三层防御校验命令。违禁 → SecurityError(cmd_not_allowed)。

    注意：need_confirm 档不做校验拦截，由调用方在确认后重放执行。
    """
    if not cmd or not isinstance(cmd, str):
        raise SecurityError("invalid_args", "cmd must be a non-empty string", 400)
    stripped = cmd.strip()

    # 第 3 层：违禁子串（在白名单判断之前先查，防 "python -c ... powershell" 类嵌套）
    low = stripped.lower()
    for bad in config.CMD_FORBIDDEN_SUBSTRINGS:
        if bad in low:
            raise SecurityError(
                "cmd_not_allowed",
                f"command rejected: contains forbidden token '{bad.strip()}'",
                403,
            )

    # 第 1 层：首 token 前缀白名单
    first = stripped.split()[0].lower()
    if not first.startswith(tuple(s.lower() for s in config.CMD_ALLOW_PREFIXES)):
        raise SecurityError(
            "cmd_not_allowed",
            f"command '{first}' is not in the allow-list",
            403,
        )
    # 前缀匹配必须落在 token 边界：git.exe 允许、gitx 拒绝
    matched = False
    for prefix in config.CMD_ALLOW_PREFIXES:
        p = prefix.lower()
        if first == p or first.startswith(p + "."):
            matched = True
            break
    if not matched:
        raise SecurityError("cmd_not_allowed", "command is not in the allow-list (boundary)", 403)

    # 第 2 层：元字符黑名单（% ^ 也拒，防环境变量展开与转义拼接）
    for ch in config.CMD_FORBIDDEN_CHARS:
        if ch in stripped:
            raise SecurityError(
                "cmd_not_allowed",
                f"command rejected: metacharacter '{ch}' not allowed",
                403,
            )

    # need_confirm 档位：不在此抛错，由上层判断
    low2 = stripped.lower()
    for tag in config.CMD_NEED_CONFIRM_SUBSTRINGS:
        if tag in low2:
            # 走确认流程不算拒绝；由 app 层处理
            return "NEED_CONFIRM"  # type: ignore[return-value]

    return None


def cmd_needs_confirm(cmd: str) -> bool:
    low = cmd.strip().lower()
    return any(tag in low for tag in config.CMD_NEED_CONFIRM_SUBSTRINGS)


# ---------------------------------------------------------------------------
# confirm token
# ---------------------------------------------------------------------------

def make_confirm_token(args_hash: str) -> str:
    token = uuid.uuid4().hex + secrets.token_hex(8)
    now = time.time()
    # 清理过期 token
    for k in [k for k, (exp, _) in _CONFIRM_TOKENS.items() if exp < now]:
        _CONFIRM_TOKENS.pop(k, None)
    _CONFIRM_TOKENS[token] = (now + config.CONFIRM_TOKEN_TTL_SECONDS, args_hash)
    return token


def consume_confirm_token(token: str, args_hash: str) -> bool:
    """一次性消费。绑定 args_hash 防跨请求重放。"""
    item = _CONFIRM_TOKENS.pop(token, None)
    if item is None:
        return False
    expire_ts, bound_hash = item
    if time.time() > expire_ts:
        return False
    return secrets.compare_digest(bound_hash, args_hash)


def hash_args(tool: str, args: dict) -> str:
    import hashlib
    import json
    payload = json.dumps({"t": tool, "a": args}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# 熔断（循环深度）
# ---------------------------------------------------------------------------

def check_loop_breaker(session_id: str) -> None:
    """同一 session 在窗口内 exec 次数超限 → 熔断。"""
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


# ---------------------------------------------------------------------------
# Origin 校验
# ---------------------------------------------------------------------------

def validate_origin(origin: str | None, referer: str | None) -> None:
    """GM_xmlhttpRequest 可能不带 Origin —— 缺头放行（本机回环信任），
    带了就必须在白名单内。这是"宽松校验"，真实防线是回环绑定。"""
    if origin:
        if origin not in config.ALLOWED_ORIGINS:
            raise SecurityError("bad_origin", "origin not allowed", 403)
    if referer:
        # 只校验前缀（页面路径变化不影响）
        if not any(referer.startswith(o + "/") or referer == o for o in config.ALLOWED_ORIGINS):
            raise SecurityError("bad_origin", "referer not allowed", 403)
