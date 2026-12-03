"""FastAPI 入口（RFC v2 §2.2）。

认证：X-Bridge-Token + Host 头校验（P0-2）。
错误约定：工具业务失败 → 200+ok:false；安全拒绝 → 403；熔断 → 429；
未知工具/坏参 → 400；未捕获异常 → 500 全栈日志。
"""
from __future__ import annotations

import json
import logging
import time
import unicodedata

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse

from . import config, security
from .tools import TOOLS, NeedsConfirm, ToolError

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("yuanbao-bridge")

_BRIDGE_TOKEN = security.ensure_token()

app = FastAPI(
    title="Yuanbao Bridge Local Server",
    version=str(config.PROTOCOL_VERSION),
    docs_url=None, redoc_url=None, openapi_url=None,   # P2：关闭无鉴权文档端点
)


@app.middleware("http")
async def limit_request_body(request: Request, call_next):
    """请求体上限（RFC v2.1 资源边界）：超大 body 直接 413，不进 JSON 解析。"""
    cl = request.headers.get("content-length")
    if cl:
        try:
            if int(cl) > config.MAX_REQUEST_BYTES:
                return _err("body_too_large", "request body exceeds limit", 413)
        except ValueError:
            return _err("invalid_args", "invalid content-length", 400)
    return await call_next(request)


def _display_safe(s: str) -> str:
    """确认弹窗展示用：转义控制符与零宽/格式字符（防视觉伪装）。"""
    out = []
    for ch in s:
        if ch in ("\n", "\t"):
            out.append(ch)
            continue
        cat = unicodedata.category(ch)
        out.append(f"\\u{ord(ch):04x}" if cat in ("Cc", "Cf") else ch)
    return "".join(out)


def _err(code: str, message: str, status: int) -> JSONResponse:
    return JSONResponse({"ok": False, "error": message, "code": code}, status_code=status)


def _auth(request: Request, *, need_token: bool = True) -> JSONResponse | None:
    """Host 校验（所有端点）+ Token 校验（/exec、/config）。"""
    try:
        security.check_host(request.headers.get("host"))
    except security.SecurityError:
        security.audit("reject_bad_host", host=request.headers.get("host"),
                       client=request.client.host if request.client else "?")
        return _err("bad_host", "host header not allowed", 403)
    if need_token:
        try:
            security.check_token(request.headers.get("x-bridge-token"), _BRIDGE_TOKEN)
        except security.SecurityError:
            security.audit("reject_bad_token",
                           client=f"{request.client.host}:{request.client.port}" if request.client else "?",
                           path=request.url.path)
            return _err("token_invalid", "bridge token missing or invalid", 403)
    return None


@app.get("/health")
async def health(request: Request) -> JSONResponse:
    # Host 校验对所有端点生效（P1-2：此前 health 漏检）
    try:
        security.check_host(request.headers.get("host"))
    except security.SecurityError:
        security.audit("reject_bad_host", host=request.headers.get("host"),
                       client=request.client.host if request.client else "?")
        return _err("bad_host", "host header not allowed", 403)
    return JSONResponse({"ok": True, "protocol_version": config.PROTOCOL_VERSION})


@app.get("/config")
async def get_config(request: Request) -> JSONResponse:
    denied = _auth(request)
    if denied:
        return denied
    return JSONResponse({
        "ok": True,
        "protocol_version": config.PROTOCOL_VERSION,
        "sandbox_roots": [str(r) for r in config.SANDBOX_ROOTS],
        "max_loop_depth": config.MAX_LOOP_DEPTH,
        "result_max_bytes": config.RESULT_MAX_BYTES,
        "cmd_timeout_ms": config.CMD_TIMEOUT_SECONDS * 1000,
        "tools": [{"name": k, "desc": v["desc"]} for k, v in sorted(TOOLS.items())],
    })


MOCK_PAGE = """<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<title>Yuanbao Bridge Mock</title>
<style>
body{{font:14px/1.6 sans-serif;max-width:720px;margin:20px auto;padding:0 12px}}
#chat{{border:1px solid #ccc;border-radius:8px;min-height:300px;padding:10px;margin-bottom:10px}}
.msg{{margin:6px 0;padding:8px 10px;border-radius:8px;white-space:pre-wrap}}
.user{{background:#eef4ff}}
.assistant{{background:#f5f5f5}}
textarea{{width:100%;height:70px}}
</style></head><body>
<h3>Yuanbao Bridge · 本地 Mock 页面</h3>
<p>用于不登录元宝时验证"脚本 ⇄ 本地服务"链路。试试："列出目录" 或 "读取测试文件"。</p>
<div id="chat"></div>
<textarea placeholder="输入消息…"></textarea>
<button class="send">发送</button>
<script>
(function(){{
  var ROOT = {root_json};
  var chat = document.getElementById('chat');
  function add(cls, text) {{
    var d = document.createElement('div');
    d.className = 'msg ' + cls;
    d.textContent = text;
    chat.appendChild(d);
    return d;
  }}
  function reply(text) {{
    if (/列出|目录|list/i.test(text)) {{
      return '[[TOOL]] list_dir {{"path": "' + ROOT.replace(/\\\\/g, '\\\\\\\\') + '"}} [[/TOOL]]';
    }}
    if (/读取|read/i.test(text)) {{
      return '[[TOOL]] read_file {{"path": "' + ROOT.replace(/\\\\/g, '\\\\\\\\') + '\\\\README-DEMO.txt"}} [[/TOOL]]';
    }}
    return '(mock) 收到：' + text;
  }}
  document.querySelector('button.send').addEventListener('click', function () {{
    var ta = document.querySelector('textarea');
    var text = ta.value.trim();
    if (!text) return;
    add('user', text);
    ta.value = '';
    var m = add('assistant', '思考中…');
    setTimeout(function () {{ m.textContent = reply(text); }}, 250);
  }});
}})();
</script></body></html>"""


@app.get("/mock")
async def mock_page(request: Request) -> HTMLResponse:
    """本地 mock 聊天页：不登录元宝即可端到端验证桥接链路（仅回环可访问）。"""
    try:
        security.check_host(request.headers.get("host"))
    except security.SecurityError:
        return HTMLResponse("<h3>bad host</h3>", status_code=403)
    root = str(config.SANDBOX_ROOTS[0]) if config.SANDBOX_ROOTS else "."
    return HTMLResponse(MOCK_PAGE.format(root_json=json.dumps(root)))


@app.post("/exec")
async def exec_tool(request: Request) -> JSONResponse:
    denied = _auth(request)
    if denied:
        return denied

    try:
        raw = await request.body()
    except Exception:
        return _err("invalid_args", "cannot read request body", 400)
    if len(raw) > config.MAX_REQUEST_BYTES:   # chunked 传输兜底（中间件只看 CL）
        return _err("body_too_large", "request body exceeds limit", 413)
    try:
        body = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        security.audit("reject_bad_json", client=request.client.host if request.client else "?")
        return _err("invalid_json", "request body is not valid JSON", 400)
    if not isinstance(body, dict):
        return _err("invalid_args", "request body must be a JSON object", 400)

    tool = body.get("tool")
    args = body.get("args", {})
    confirm_token = body.get("confirm_token")
    session_id = str(body.get("session_id", "default"))[:128]

    if tool not in TOOLS:
        return _err(
            "unknown_tool",
            f"unknown tool '{tool}'; available: {', '.join(sorted(TOOLS))}",
            400,
        )
    if not isinstance(args, dict):
        return _err("invalid_args", "args must be a JSON object", 400)
    if confirm_token is not None and not isinstance(confirm_token, str):
        return _err("invalid_args", "confirm_token must be a string", 400)

    try:
        security.check_loop_breaker(session_id)
    except security.SecurityError as e:
        security.audit("loop_breaker", session=session_id)
        return _err(e.code, e.message, e.status)

    # token 绑定 tool+args+session（P2：跨会话复用也拒绝）
    args_hash = security.hash_args(f"{tool}::{session_id}", args)

    fn = TOOLS[tool]["fn"]
    confirmed = False
    if confirm_token:
        if not security.consume_confirm_token(confirm_token, args_hash):
            security.audit("reject_bad_confirm_token", session=session_id, tool=tool)
            return _err("bad_confirm_token", "confirm token invalid or expired", 403)
        confirmed = True

    t0 = time.monotonic()
    try:
        if tool == "run_cmd":
            result = fn(args, _confirmed=confirmed)
        else:
            result = fn(args)
    except NeedsConfirm as nc:
        token = security.make_confirm_token(args_hash)
        security.audit("confirm_issued", tool=tool, args=nc.cmd)
        return JSONResponse({
            "ok": False,
            "need_confirm": True,
            "confirm_question": f"元宝请求执行命令（完整命令）:\n{_display_safe(nc.cmd)}\n\n确认执行？",
            "confirm_token": token,
        }, status_code=200)
    except security.SecurityError as e:
        security.audit("security_reject", tool=tool, code=e.code, args=args)
        return _err(e.code, e.message, e.status)
    except ToolError as e:
        security.audit("tool_error", tool=tool, code=e.code, args=args)
        return JSONResponse({
            "ok": False, "error": f"[{e.code}] {e.message}", "need_confirm": False,
        }, status_code=200)
    except Exception:
        log.exception("unhandled exception executing %s", tool)
        security.audit("internal_error", tool=tool)
        return _err("internal_error", "internal server error (see server logs)", 500)

    dt = time.monotonic() - t0
    # P1-6：成功执行也记录目标（事后可追溯读了什么/写了什么/跑了什么）
    target = args.get("path") or args.get("cmd") or ""
    security.audit("exec_ok", tool=tool, target=target, confirmed=confirmed,
                   elapsed_ms=int(dt * 1000), result_len=len(result) if isinstance(result, str) else 0)
    return JSONResponse({
        "ok": True, "result": result, "need_confirm": False, "elapsed_ms": int(dt * 1000),
    })


@app.post("/loop-reset")
async def loop_reset(request: Request) -> JSONResponse:
    """脚本侧"手动继续"按钮触发：重置该 session 的熔断计数。"""
    denied = _auth(request)
    if denied:
        return denied
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return _err("invalid_json", "request body is not valid JSON", 400)
    sid = str(body.get("session_id", "default"))
    security.reset_loop_breaker(sid)
    security.audit("loop_reset", session=sid)
    return JSONResponse({"ok": True})


def main() -> None:
    import uvicorn
    print("=" * 62)
    print("Yuanbao Bridge 本地服务 (RFC v2)")
    print(f"  监听:   http://{config.HOST}:{config.PORT}")
    print(f"  沙箱:   {[str(r) for r in config.SANDBOX_ROOTS]}")
    print(f"  协议:   v{config.PROTOCOL_VERSION}")
    print(f"  Token:  已生成/复用于 {config.TOKEN_FILE}")
    print(f"          值: {_BRIDGE_TOKEN}")
    print("  请把上面的 Token 粘贴进油猴脚本首次运行的输入框。")
    print("=" * 62)
    uvicorn.run(app, host=config.HOST, port=config.PORT, log_level="info")


if __name__ == "__main__":
    main()
