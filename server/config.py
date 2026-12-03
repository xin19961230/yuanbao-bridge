"""Yuanbao Bridge 本地服务 — 配置。

所有可调参数集中在此。安全相关默认值宁紧勿松。
"""
from __future__ import annotations

import os
from pathlib import Path

# ---------------------------------------------------------------------------
# 服务
# ---------------------------------------------------------------------------
HOST = "127.0.0.1"          # 仅回环绑定，绝不 0.0.0.0
PORT = 8765
PROTOCOL_VERSION = 1        # 脚本与服务端 major 版本需一致

# 允许的 Origin（Tampermonkey GM_xmlhttpRequest 可能不带 Origin，
# 因此 Origin 校验只是"带了就必须对"，缺头不拒绝 —— 见 security.py 的说明）
ALLOWED_ORIGINS = {
    "https://yuanbao.tencent.com",
    "http://127.0.0.1:8765",   # 本机自测
    "http://localhost:8765",    # 本机自测
}

# ---------------------------------------------------------------------------
# 文件沙箱
# ---------------------------------------------------------------------------
# 默认沙箱：项目内 ./sandbox（存在则使用）。可用环境变量 YB_SANDBOX_ROOT 覆盖。
_DEFAULT = Path(__file__).resolve().parent.parent / "sandbox"
SANDBOX_ROOTS: list[Path] = [
    Path(os.environ.get("YB_SANDBOX_ROOT", _DEFAULT)).resolve()
]

TRASH_DIR_NAME = ".trash"           # 写覆盖前的备份目录（位于各沙箱根下）
READ_MAX_BYTES = 1 * 1024 * 1024    # read_file 上限 1MB
RESULT_MAX_BYTES = 32 * 1024        # 回传给模型的结果截断 32KB

# ---------------------------------------------------------------------------
# run_cmd 约束
# ---------------------------------------------------------------------------
CMD_TIMEOUT_SECONDS = 120
CMD_OUTPUT_MAX_CHARS = 10_000

# 前缀白名单：命令行第一个 token 必须以下列之一开头（大小写不敏感）
CMD_ALLOW_PREFIXES = (
    "git", "python", "py", "node", "npm", "npx", "pip",
    "dir", "type", "findstr", "tree", "echo", "where",
)

# 拼接/元字符黑名单：参数中出现即拒绝（防 & | && || > < 反引号 换行 等）
CMD_FORBIDDEN_CHARS = ("&", "|", ">", "<", "`", "\n", "\r", "%", "^")

# 违禁子串黑名单：整条命令中出现即硬拒绝（无需确认，直接 403）
CMD_FORBIDDEN_SUBSTRINGS = (
    "rm ", "rm/", "del ", "rmdir", "rd /s", "format", "shutdown",
    "taskkill", "reg ", "regedit", "diskpart", "cipher", "vssadmin",
    "powershell", "pwsh", "cmd", "cmd.exe", "start ", "call ",
    "bash", "sh ", "wsl", "certutil", "curl", "wget",
)

# 危险规则（需要浏览器侧 confirm 的）：MVP 收敛为"违禁即拒"，
# 不提供 need_confirm 中间态之外的第二档。git push 等进 NEED_CONFIRM
CMD_NEED_CONFIRM_SUBSTRINGS = (
    "git push", "git reset --hard", "pip install",
)

# ---------------------------------------------------------------------------
# ReAct 循环
# ---------------------------------------------------------------------------
MAX_LOOP_DEPTH = 8          # 服务端也计数：同一"会话"连续 exec 超过该值则熔断
LOOP_WINDOW_SECONDS = 300   # 熔断计数窗口

# ---------------------------------------------------------------------------
# confirm token
# ---------------------------------------------------------------------------
CONFIRM_TOKEN_TTL_SECONDS = 60
