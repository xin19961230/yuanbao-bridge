"""FastAPI 入口：POST /exec, GET /health。

错误处理约定（RFC §2.2）：
  - 未知工具/参数错误 → 400 {"ok": false, "error": ...}
  - 安全拒绝（越界/违禁命令）→ 403
  - 熔断 → 429
  - 工具执行失败（文件不存在等）→ 200 + {"ok": false, "error": ...}（业务态）
  - 未捕获异常 → 500（必须打全栈日志，不吞）
"""
from __future__ import annotations

import json
import logging
import time

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from . import config, security
from .tools import TOOLS, ToolError, _NeedsConfirm

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("yuanbao-bridge")

app = FastAPI(title="Yuanbao Bridge Local Server", version=str(config.PROTOCOL_VERSION))


def _err(code: str, message: str, status: int) -> JSONResponse:
    return JSONResponse({"ok": False, "error": message, "code": code}, status_code=status)


@app.get("/health")
async def health() -> dict:
    return {
        "ok": True,
        "protocol_version": config.PROTOCOL_VERSION,
        "sandbox_roots": [str(r) for r in config.SANDBOX_ROOTS],
        "server_time": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


@app.post("/exec")
async def exec_tool(request: Request) -> JSONResponse:
    # ---- Origin / Referer 校验 ----
    origin = request.headers.get("origin")
    referer = request.headers.get("referer")
    try:
        security.validate_origin(origin, referer)
    except security.SecurityError as e:
        log.warning("origin rejected: %s", origin)
        return _err(e.code, e.message, e.status)

    # ---- 解析 body ----
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return _err("invalid_json", "request body is not valid JSON", 400)
    if not isinstance(body, dict):
        return _err("invalid_args", "request body must be a JSON object", 400)

    tool = body.get("tool")
    args = body.get("args", {})
    confirm_token = body.get("confirm_token")
    session_id = body.get("session_id", "default")

    if tool not in TOOLS:
        return _err(
            "unknown_tool",
            f"unknown tool '{tool}'; available: {', '.join(sorted(TOOLS))}",
            400,
        )
    if not isinstance(args, dict):
        return _err("invalid_args", "args must be a JSON object", 400)

    # ---- 熔断 ----
    try:
        security.check_loop_breaker(session_id)
    except security.SecurityError as e:
        log.warning("loop breaker tripped for session %s", session_id)
        return _err(e.code, e.message, e.status)

    args_hash = security.hash_args(tool, args)

    # ---- 执行 ----
    fn = TOOLS[tool]["fn"]
    confirmed = False
    if confirm_token:
        if not security.consume_confirm_token(confirm_token, args_hash):
            return _err("bad_confirm_token", "confirm token invalid or expired", 403)
        confirmed = True

    t0 = time.monotonic()
    try:
        if tool == "run_cmd":
            result = fn(args, _confirmed=confirmed)
        else:
            result = fn(args)
    except _NeedsConfirm as nc:
        token = security.make_confirm_token(args_hash)
        log.info("need_confirm for cmd: %r", nc.cmd)
        return JSONResponse(
            {
                "ok": False,
                "need_confirm": True,
                "confirm_question": f"元宝请求执行命令: {nc.cmd}\n确认执行？",
                "confirm_token": token,
            },
            status_code=200,
        )
    except security.SecurityError as e:
        log.warning("security reject: %s %s", e.code, e.message)
        return _err(e.code, e.message, e.status)
    except ToolError as e:
        # 工具业务失败 → 200 + ok:false（模型可读，可改道重试）
        log.info("tool error: %s %s", e.code, e.message)
        return JSONResponse(
            {"ok": False, "error": f"[{e.code}] {e.message}", "need_confirm": False},
            status_code=200,
        )
    except Exception:
        # 未捕获异常 → 500 全栈日志（严禁吞）
        log.exception("unhandled exception executing %s", tool)
        return _err("internal_error", "internal server error (see server logs)", 500)

    dt = time.monotonic() - t0
    log.info(
        "exec tool=%s args=%s ok dt=%.2fs result_len=%d",
        tool, _short_args(args), dt, len(result) if isinstance(result, str) else 0,
    )
    return JSONResponse(
        {"ok": True, "result": result, "need_confirm": False, "elapsed_ms": int(dt * 1000)}
    )


def _short_args(args: dict) -> str:
    s = json.dumps(args, ensure_ascii=False, default=str)
    return s if len(s) <= 200 else s[:200] + "..."


def main() -> None:
    import uvicorn
    print("=" * 60)
    print("Yuanbao Bridge 本地服务")
    print(f"  监听:   http://{config.HOST}:{config.PORT}")
    print(f"  沙箱:   {[str(r) for r in config.SANDBOX_ROOTS]}")
    print(f"  协议:   v{config.PROTOCOL_VERSION}")
    print("=" * 60)
    uvicorn.run(app, host=config.HOST, port=config.PORT, log_level="info")


if __name__ == "__main__":
    main()
