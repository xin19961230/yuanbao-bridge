"""Yuanbao Bridge 本地服务 — 配置（RFC v2）。

安全默认值宁紧勿松。运行时可用环境变量覆盖沙箱根。
"""
from __future__ import annotations

import os
from pathlib import Path

# ---------------------------------------------------------------------------
# 服务
# ---------------------------------------------------------------------------
HOST = "127.0.0.1"
PORT = int(os.environ.get("YB_PORT", "8765"))   # 端口冲突时用 YB_PORT 覆盖
PROTOCOL_VERSION = 1

# Host 头允许集合按当前端口动态生成（封 DNS rebinding；支持自定义端口）
def allowed_hosts() -> set[str]:
    return {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}

# Bridge Token 与审计日志的家：沙箱外固定目录
STATE_DIR = Path(os.environ.get("YB_STATE_DIR", Path.home() / ".yuanbao-bridge"))
TOKEN_FILE = STATE_DIR / "token"
AUDIT_FILE = STATE_DIR / "audit.log"

# ---------------------------------------------------------------------------
# 文件沙箱（RFC §3.2）
# ---------------------------------------------------------------------------
_DEFAULT = Path(__file__).resolve().parent.parent / "sandbox"
_raw_roots = os.environ.get("YB_SANDBOX_ROOTS", str(_DEFAULT))
SANDBOX_ROOTS: list[Path] = [Path(r).resolve() for r in _raw_roots.split(";") if r.strip()]

TRASH_DIR_NAME = ".trash"
READ_MAX_BYTES = 1 * 1024 * 1024
WRITE_MAX_BYTES = 2 * 1024 * 1024      # 单次写入上限（防意外巨量内容）
MAX_REQUEST_BYTES = WRITE_MAX_BYTES + 256 * 1024   # HTTP 请求体上限（含 JSON 开销）
LIST_MAX_ENTRIES = 500                  # list_dir 最大条目数（防大目录撑爆结果）
RESULT_MAX_BYTES = 32 * 1024
BINARY_HEX_PREVIEW = 64          # 二进制文件前 64 字节 hex 摘要（P2-4）

# NTFS 保留设备名（RFC §3.2 预检 4）
NTFS_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

# ---------------------------------------------------------------------------
# run_cmd（RFC §2.3 argv 引擎）
# ---------------------------------------------------------------------------
CMD_TIMEOUT_SECONDS = 120
CMD_OUTPUT_MAX_CHARS = 10_000

# 原始串层纵深防御：出现即拒（主防线是 argv 模式表）
CMD_FORBIDDEN_CHARS = ("&", "|", ">", "<", "`", "%", "^", "!", "\n", "\r", "'")

# 模式表（RFC §2.3）：program -> {"auto": [...], "confirm": [...], "deny": [...]}
# auto: 子命令/首参模式在表内 → 直接执行
# confirm: 在表内 → 需浏览器确认
# deny: 一律硬拒（含确认也不行）；不在任何表中的子命令 → 硬拒
CMD_PATTERNS: dict[str, dict[str, tuple[str, ...]]] = {
    "git": {
        "auto": ("status", "log", "diff", "show", "branch",
                 "--version", "--help", "-v", "-h", "help"),
        # 写操作与网络操作全部需确认（P0-1/P1-1：fetch 是网络+可指定执行程序的复合原语）
        "confirm": ("push", "pull", "reset", "fetch", "add", "commit", "stash"),
        "deny": ("-c", "config", "--upload-pack", "--receive-pack", "apply",
                 "am", "archive", "bisect", "clone", "gc", "init", "merge",
                 "mv", "rebase", "rm", "tag", "worktree", "remote"),
    },
    "python": {
        "auto": ("--version", "-V", "-h", "--help"),
        "confirm": (),   # 沙箱内脚本由 is_script_in_sandbox 动态判定
        "deny": ("-c", "-m", "-i", "-", "-W", "-X"),
    },
    "node": {
        "auto": ("--version", "-v", "-h"),
        "confirm": (),
        "deny": ("-e", "-p", "--eval", "-i", "-r", "--inspect"),
    },
    "pip": {
        "auto": ("list", "show", "freeze", "--version", "-V", "--help"),
        "confirm": (),
        "deny": ("install", "uninstall", "download", "wheel", "-r", "--requirement",
                 "--path", "--target"),
    },
    "findstr": {
        "auto": (),      # 任意参数（路径校验另做）
        "confirm": (),
        "deny": ("/f:", "/g:", "@"),
    },
    "where": {
        "auto": (),
        "confirm": (),
        "deny": (),
    },
}

# python/node 执行脚本：脚本绝对路径必须落在沙箱内（validate_path）
SCRIPT_RUNNERS = ("python", "node")

# git 危险 flag（出现在任意参数位置都硬拒；RFC §2.3 flag 面加固）
# git 危险 flag 兜底精确项（小写比较）：-c 配置注入；-f 强删等价（-F 读任意文件见前缀）
GIT_DENY_ARG_EXACT = ("-c", "-f")

# 附着式短选项簇（-F<path> / -aF<path> / -c<cfg>）：簇内命中危险字母即拒
GIT_DANGEROUS_SHORT_LETTERS = ("c", "C", "f", "F")
# 取值型短选项字母：其后的字符是值不是 flag（如 -mfix 的 fix）
GIT_SHORT_VALUE_LETTERS = ("m", "S", "t", "u", "o", "b", "B", "D", "M", "X", "J", "L", "R", "W", "e", "l", "x")
GIT_DENY_ARG_PREFIXES = (
    "--upload-pack", "--receive-pack", "--exec-path", "--output",
    "--ext-diff", "--textconv", "--config-env", "--git-dir", "--work-tree",
    "--namespace", "--no-pager=", "--pager=",
    "--no-index",     # P0-4：读沙箱外任意文件（含 token 文件）
    "--exec",         # push 的任意执行面
    "--file",         # commit --file 可读沙箱外文件为提交信息
    "--edit-description",   # 调起编辑器（交互挂起）
)

# findstr 的危险开关：/f: /g: 从文件读列表；/d: 目录搜索；/s 递归（跟随 junction/symlink 出沙箱）
FINDSTR_DENY_ARG_PREFIXES = ("/f:", "/g:", "/d:", "/s", "@")

# where 的递归开关 /r 可枚举沙箱外目录 → 拒（RFC §3.2 读边界）
WHERE_DENY_ARG_PREFIXES = ("/r",)

# git 破坏性操作（数据丢失）→ 拒
GIT_DESTRUCTIVE_STASH = ("drop", "clear")     # git stash drop/clear
GIT_BRANCH_FORCE_DELETE = ("-D", "-f", "--force")   # git branch 强制删除等价形式

# ---------------------------------------------------------------------------
# ReAct 循环熔断（服务端侧，独立于脚本侧计数）
# ---------------------------------------------------------------------------
MAX_LOOP_DEPTH = 8
LOOP_WINDOW_SECONDS = 300

# ---------------------------------------------------------------------------
# confirm token
# ---------------------------------------------------------------------------
CONFIRM_TOKEN_TTL_SECONDS = 180

# ---------------------------------------------------------------------------
# 审计日志
# ---------------------------------------------------------------------------
AUDIT_MAX_BYTES = 1 * 1024 * 1024
AUDIT_BACKUP_COUNT = 3
