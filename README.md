# Yuanbao Local Agent

在**腾讯元宝网页版**里用自然语言驱动本机文件和命令。v0.5.0 改为**本地控制器架构**：Node 24 本机桥拥有 Agent 循环与工具执行，元宝只负责文本推理/动作 JSON，不再要求元宝“主动调用本地工具”。

> 2026-12-04 真实元宝验收通过三条闭环：
> 1. 随机虚构订单文件 → 元宝只返回 `订单：<随机编号>` / `合计：76元` → 本地写入 → 读回逐字一致；
> 2. `找到 demo.ts 里的 foo 改成 bar` → 元宝返回 `read_file`/`edit_file`/`finish` 动作 → 本地修改成功；
> 3. `运行 node demo.js` → 本地 Shell 返回 `SHELL_OK`。
>
> 证据：`%TEMP%\yb-live-agent-results-nTKamV\`（截图 + `result.json`），使用专用独立浏览器 profile，未使用日常浏览器会话。

## 架构

```
元宝网页版（只产出文本/动作 JSON）
  ⇅ Tampermonkey：拦截任务、发送内部提示、锚点捕获回复、时间线面板
Node 24 本机桥 127.0.0.1:8766（拥有 Agent 循环）
  ⇄ 工具：list_files / read_file / write_file / edit_file / move_file / delete_file / grep_search / run_shell
  ⇄ 快照、审计、路径策略、模型通道单飞、心跳/取消
```

- **本地控制器**：任务状态机在 Node 桥内运行；每轮向元宝请求一个动作 JSON，校验后本地执行，结果作为观察回灌，直到 `finish`。
- **绝不静默停住**：模型超时、空回复、锚点丢失、非法动作都有明确重试/暂停；不会出现“元宝回复一句后桥没反应”。
- **确定性兜底**：`读取→总结`、`读取→处理→写入` 不依赖模型规划；模型不配合时仍可完成。
- **真实模型已验证**：动作 JSON 探针读取/搜索/修改 3/3 合法，`request_id` 回显 3/3。

## 快速开始（新架构）

```powershell
cd C:\Users\wumingxin\yuanbao-bridge

# 1. 初始化 v4 配置与 Token（状态目录 %USERPROFILE%\.yuanbao-local-agent-v4）
npm run init:agent

# 2. 启动 Node 桥（默认 8766，控制台会打印 Token）
npm run serve:agent

# 3. Tampermonkey 安装 userscript/dist/yuanbao-local-agent.user.js
#    首次运行粘贴 Token；菜单可设置 Node 桥地址/Agent 模式/工作区

# 4. 刷新元宝页面，在聊天框直接输入：
列出当前目录
读取 README.md 并总结
读取 demo.txt，提取关键信息，写入 summary.txt
找到 demo.ts 里的 foo 改成 bar
运行 node demo.js
```

右侧面板显示任务状态、每一步工具、错误与结果；“停止/重试/显示原始协议/工作区/自检”均可用。内部提示默认会出现在聊天里，折叠为尽力而为，**以面板时间线为准**。

## 能力与边界

| 能力 | 状态 |
|---|---|
| 直接列目录/读文件/写文件/运行命令 | ✅ 已实现 |
| 读取→总结、读取→处理→写入（写入读回核验） | ✅ 真实元宝通过 |
| 开放动作循环（read/edit/grep/write/shell + finish） | ✅ 真实元宝通过 |
| `move_file` / `delete_file`（软删除到 `.yba-trash`） | ✅ 已实现 |
| `shell_job` 后台任务 / `guarded` 面板审批 | ⏳ 下一阶段 |
| Word/PDF `read_doc` | ⏳ 未纳入本期 |
| 内部提示完全折叠、卡片化 | ⏳ 当前面板时间线为主 |

- 默认 `risk.mode = "full"`：任意本机路径与 Shell；写前快照、审计、`/rollback`、`.git`/状态目录/`.yba-trash` 保护仍在。
- `run_shell` 在 full 模式下等价于当前 Windows 用户权限；这是明确的安全选择。文件内容与路径会发送给元宝云端。
- 旧 Python 桥（8765）与旧油猴脚本仍保留，互不覆盖；新脚本只连 Node 8766。

## 测试

```powershell
npm run test:agent      # 44 项：配置/路径/工具/动作解析/Agent/HTTP/油猴 jsdom 端到端
npm test                # 91 项：旧协议与 DOM 回归
npm run test:py         # 212 项：Python legacy 安全与工具回归
npm run build:agent     # 构建 userscript/dist/yuanbao-local-agent.user.js
node scripts/live-agent.mjs   # 真实元宝三条闭环（需专用 profile 已登录）
powershell -ExecutionPolicy Bypass -File scripts\verify.ps1   # 全量验证
```

动作探针：`node scripts/probe-action.mjs read|search|edit`。

## 文档

- [docs/rfc-0002-yuanbao-local-agent-v4.md](docs/rfc-0002-yuanbao-local-agent-v4.md) — 新架构 RFC（P0=0，五轮复审）
- [rfc_0001_yuanbao_local_agent_v3.md](rfc_0001_yuanbao_local_agent_v3.md) — 旧 v3 设计（模型输出工具标记，已被真实验证否定为主链路）
- [docs/INSTALL.md](docs/INSTALL.md) — 安装与排障
- [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) — 验收清单
- [docs/ROADMAP.md](docs/ROADMAP.md) — 下一阶段

## 状态

- RFC 五轮独立复审 **P0=0**；Node 新架构 44 项、旧 Node 91 项、Python 212 项全绿。
- 真实元宝三条闭环通过（内容处理、开放编辑、Shell）；证据在本机临时目录。
- 未完成：后台 `shell_job`/guarded 审批/文档读取/完整卡片折叠。
- 改动未提交；审阅后再决定提交与发布。
