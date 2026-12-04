# Yuanbao Bridge

让**腾讯元宝网页版**具备本地 agent 能力：元宝聊天框里一句话，模型通过 `[[TOOL]]` 标记调用你电脑上的**受控**本地工具（读写文件、执行白名单命令），结果自动回填对话。

> 方向 B 桥接方案：元宝模型 = 大脑，油猴脚本 = 神经，本地服务 = 手脚。
> 安全设计经过独立对抗性复审（3×P0 已清零），详见 `RFC.md`。

## 架构

```
元宝网页版 ⇄ Tampermonkey 脚本 ⇄ http://127.0.0.1:<端口> ⇄ 本地服务（Python）
```

- **协议**：模型输出 `[[TOOL]] tool {"args"} [[/TOOL]]`；脚本解析 → 调本地服务 → `[[TOOL_RESULT]]` 回填
- **四种工具**：`read_file` / `list_dir` / `write_file` / `run_cmd`（argv 模式表，非 shell）
- **安全**：路径沙箱 recipe、命令模式表（默认拒绝）、Bridge Token + Host 校验、`.trash` 回收站、审计日志、循环熔断

## 快速开始

```powershell
# 1. 启动本地服务（首次会生成 Bridge Token，注意控制台输出）
cd yuanbao-bridge
.\venv\Scripts\python.exe -m server.app

# 2. 装油猴 + 脚本
#    Tampermonkey 安装 userscript/yuanbao-bridge.user.js（或用构建产物）

# 3. 首次运行脚本：粘贴控制台打印的 Token
# 4. 菜单 → "注入系统提示词并发送"
# 5. 油猴菜单 → "一键自检"（逐项确认链路）→ "注入系统提示词并发送"
# 6. 在元宝里说："列出 <沙箱目录> 的文件"
```

详细步骤（含沙箱目录配置、Windows 注意事项）：见 [docs/INSTALL.md](docs/INSTALL.md)。

## 配置

| 项 | 方式 | 说明 |
|---|---|---|
| 沙箱目录 | 环境变量 `YB_SANDBOX_ROOTS`（`;` 分隔多根） | 不设置则默认仓库内 `./sandbox` |
| 状态目录 | `YB_STATE_DIR` | Token/审计日志位置，默认 `<用户主目录>\.yuanbao-bridge` |
| 端口 | 环境变量 `YB_PORT`（默认 8765） | 冲突时改端口；脚本菜单「设置服务地址」需同步 |
| 自动注入 | 油猴菜单开关 | 默认关，手动注入更可控 |

## 测试

```powershell
npm install                                          # 首次：装 jsdom（仅测试用）
.\venv\Scripts\python.exe -m pytest tests/ -q      # 服务端 211 项
npm test                                            # 协议解析 14 项 + DOM 行为 16 项（jsdom）
npm run build                                       # 重新构建油猴脚本
powershell -ExecutionPolicy Bypass -File scripts\verify.ps1   # 一键全量验证
```

## 安全边界（务必阅读）

- `run_cmd` **不是 shell**：只执行模式表内命令；**git 写/网络操作（fetch/add/commit/stash/push/pull/reset）全部需确认**（完整命令弹窗可见）
- `python`/`node` 运行脚本**每次弹确认**——"写脚本再运行"本身等价于任意代码执行，确认是唯一闸门
- 文件操作仅限沙箱目录；覆盖自动备份到 `.trash/`；无删除工具
- **文件工具不可触达 `.git` 目录**（防 hooks 植入绕过确认；`git` 命令本身在沙箱内仓库正常可用）；`GIT_CEILING_DIRECTORIES` 阻止 git 向上发现沙箱外父仓库
- Bridge Token 挡的是**跨源网页 / DNS rebinding / 局域网**调用；它**不防同用户本机进程**（能读 token 文件的进程本就有执行能力）
- 所有被拒请求与执行都写审计日志（沙箱外，字段转义防伪造）
- **单用户单机使用**：不要把服务端口暴露到局域网

## 文档

- [RFC.md](RFC.md) — 完整技术设计与复审处置记录
- [docs/INSTALL.md](docs/INSTALL.md) — 安装、配置、排障
- [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) — M3 人工验收清单（含提示注入实测）
- [docs/ROADMAP.md](docs/ROADMAP.md) — v2+ 增强项

## 状态

- M1 服务端：✅ 211 项测试全绿（含两轮对抗审计的 P0/P1 回归用例）
- M2 脚本：✅ 构建通过 + 协议单测 14 项 + jsdom 行为测试 16 项全绿
- M3 真实元宝页 E2E：⏳ 需人工验收（DOM 选择器可能需要按当前元宝版本微调 `src/bridge.js` 的 `DEFAULTS.selectors`）
- 安全评审：✅ 设计层复审（RFC v1→v2）+ 实现层审计（4×P0 清零）+ 终验（见 RFC §9）
