# RFC: Yuanbao Bridge — 元宝网页版本地工具桥（方向 B：油猴注入）

- **状态**: v2（已吸收对抗性复审全部 P0/P1；复审判定"修复 P0 后可实施"）
- **日期**: 2026-12-03
- **复审记录**: rfc-reviewer 独立对抗性复审，3×P0 + 9×P1 + 6×P2，全部处置见 §9
- **v2.1 补记（2026-12-04，实现期自查）**: git 危险 flag 任意位置扫描、`.git` 目录保护、`where /r` 拒绝、git 破坏性操作拒绝、客户端仅解析助手消息、jsdom 行为测试 8 项（含循环计数重置 bug 修复）
- **v2.2 补记（2026-12-04，实现层对抗审计后）**: 修复 4×P0（git 长选项缩写、8.3 短名绕过 .git 保护、findstr 相对路径穿越、--no-index 读沙箱外）+ 5×P1；`fetch/add/commit/stash` 降确认档；`GIT_CEILING_DIRECTORIES` 阻断父仓库发现；详见 §9 A1–A9
- **v2.3 补记（2026-12-04，独立终验后）**: 原 4×P0 全部实测闭环；终验发现新 P0——`findstr /s` 隐式递归经 junction 读沙箱外（含 Token）→ 已拒绝 `/s` 并收紧开关判定；附带 P2 修复（docs 端点关闭、chunked body 上限、health 审计、git `-F`/`--file`、pip `--path`）；详见 §9 A11–A13
- **v2.4 补记（2026-12-04，真实元宝验收后）**: 元宝当前模型自带云端沙箱工具，普通文本 `[[TOOL]]` 协议不可靠；新增“本地读取 → 元宝只生成正文 → 本地写入 → 读回核验”和“本地读取 → 元宝总结”流程，均已用真实元宝模型验收；协议回退保留，但模型不配合时明确暂停，不伪报成功。服务端 API、沙箱和确认机制不变。
- **v2 变更摘要**: run_cmd 改 argv 结构白名单引擎（P0-1）；Origin 校验废除、改 Bridge Token + Host 校验（P0-2）；路径校验 recipe 写死 + 测试矩阵（P0-3）；P1 全部纳入；P2 采纳 6 项中 5 项（P2-6 文档硬字全部修复）

---

## 0. 背景与目标

### 0.1 问题陈述

腾讯元宝网页版（yuanbao.tencent.com）是纯云端 LLM 对话产品，不支持本地文件访问、命令执行或本地自动化。目标：**保留元宝网页版作为唯一对话入口**，让元宝模型具备"读写本地文件 + 受控执行命令"的 agent 能力。

### 0.2 已排除的替代方案（决策记录）

| 方案 | 排除原因 |
|---|---|
| BrowserSkill（腾讯官方 CLI+扩展） | 对话入口变成"本地 Agent 终端"，元宝模型不参与决策 |
| Hermes Agent 元宝派网关 | 入口是元宝 App 的 bot 聊天而非网页版；依赖元宝 PAI bot 灰度权限 |
| 等待元宝官方支持 | 元宝无用户可配置 MCP、无本地执行能力，时间不可控 |

### 0.3 目标（MVP 范围）

1. 元宝网页版聊天框输入自然语言，元宝模型决定是否调用本地工具
2. 元宝输出 `[[TOOL]]` 标记协议，油猴脚本拦截解析，经 localhost HTTP 调用本地服务执行
3. 结果回填元宝对话流，模型继续推理，形成 ReAct 循环
4. 本地能力四件套：`read_file` / `write_file` / `list_dir` / `run_cmd`（受控 argv 引擎）
5. 安全边界：路径沙箱（写死 recipe）、argv 白名单、Bridge Token 认证、写操作回收站化、脚本执行/危险命令浏览器侧确认

### 0.4 非目标（Non-Goals）

- 不做元宝 App/移动端适配
- 不做多浏览器适配（MVP 仅 Chrome/Edge + Tampermonkey）
- **不做任意命令执行**——run_cmd 是"模式表内命令"执行器，不是 shell（v2 强化，见 §2.3）
- 不做生产级多用户支持（单用户单机）
- 不承诺对元宝 DOM 改版的长期兼容（选择器配置化降低维护成本）
- v2 暂不做：403 时浏览器弹窗申请扩沙箱目录（记录于 §5 OQ-2，交互降级为配置文件）

---

## 1. 系统架构

```
┌─────────────────────────────────────────────────────┐
│ 元宝网页版 (yuanbao.tencent.com)                      │
│  ┌────────────────────────────────────────────────┐ │
│  │ Tampermonkey 脚本 (yuanbao-bridge.user.js)      │ │
│  │  - ChatObserver: 监听消息 DOM + 完成信号检测      │ │
│  │  - ToolCallParser: [[TOOL]] 提取（JSON 括号匹配） │ │
│  │  - BridgeClient: GM_xmlhttpRequest + Token      │ │
│  │      → http://127.0.0.1:8765/*（timeout 130s）  │ │
│  │  - ResultInjector: 结果消毒 + 回填 + 自动发送     │ │
│  │  - ConfirmUI: 危险操作 confirm（显示完整命令）    │ │
│  │  - Bootstrap: 系统提示词注入（含真实沙箱根）      │ │
│  └────────────────────────────────────────────────┘ │
│  + 元宝模型（混元）= 大脑：决定调用什么工具             │
└─────────────────────────────────────────────────────┘
              │ HTTP localhost-only + X-Bridge-Token
              ▼
┌─────────────────────────────────────────────────────┐
│ 本地服务 (server/, Python FastAPI)                    │
│  - POST /exec    工具执行（Token + Host 校验）         │
│  - GET  /config  沙箱根/上限等运行参数（Token）        │
│  - GET  /health  无敏感信息健康检查（免 Token）        │
│  - 路径沙箱: 预检→realpath→commonpath（§3.2 recipe）   │
│  - run_cmd: argv 引擎 shell=False（§2.3 模式表）       │
│  - .trash 回收站（防写保护 + fsync 顺序）              │
│  - 审计日志: 沙箱外滚动文件，允许与拒绝都记             │
│  - 绑定 127.0.0.1 only；Bridge Token 存用户主目录      │
└─────────────────────────────────────────────────────┘
```

### 1.1 ReAct 工作循环

```
用户: "读取 <sandbox>\a.txt 总结一下"
  → 元宝模型输出: [[TOOL]] read_file {"path": "..."} [[/TOOL]]
  → 脚本提取（§2.1）→ POST /exec（X-Bridge-Token）
  → 服务端校验 → 执行 → {"ok": true, "result": "..."}
  → 脚本消毒结果（[[ → ⟦）→ 包装 [[TOOL_RESULT]] 自动回填发送
  → 元宝模型看到结果 → 输出总结（无标记）→ 循环结束
```

**循环计数（P1-4 修复）**：深度计数器绑定"用户手动发送"为起点——脚本自动回填**不重置**计数；每次自动回填 +1；达到上限（默认 8）后**硬停**（不再回填），浮层显示"已达循环上限 [继续]"按钮，用户点击后重置并继续。服务端另有独立熔断（§2.2 429）。

**不完整标记看门狗（P1-4 修复）**：回复已完成但只存在不完整的 `[[TOOL]]`（JSON 不平衡或无 `[[/TOOL]]` 闭合）→ **丢弃并浮层告警**，不进入"观察下一帧"式无限等待。另有全局硬超时（90s 无完成信号 → 放弃本轮 + 告警）。

---

## 2. 协议设计

### 2.1 工具调用标记协议（模型侧）

元宝混元模型无 function calling，采用提示词约定标记协议：

```
[[TOOL]] <tool_name> <json-args> [[/TOOL]]
```

**提取算法（v2 精确化，解决 P1-3 嵌套转义）**：

1. 在**已完成**的助手回复文本中定位第一个 `[[TOOL]]`；无 → 不动作
2. 跳过空白，读工具名（`[a-z_][a-z0-9_]*`）
3. 下一字符为 `{` → 进入 **JSON 字符串感知的括号匹配**：跟踪 in-string/转义/深度，直到深度归零得到 JSON 子串 → `JSON.parse`
   - 内容里出现 `[[/TOOL]]` 字面量**不影响**（括号匹配穿透字符串内容）——模型把含标记的文件写进 write_file content 不会截断
4. JSON 平衡后：跳过空白，**必须**紧跟 `[[/TOOL]]`；缺失 → 判定不完整 → 丢弃 + 告警（看门狗）
5. 下一字符非 `{` → 退化解析：read_file/list_dir 取剩余整行为 `{"path": <行>}`；write_file/run_cmd **拒绝退化**（content/cmd 必须走 JSON）→ 丢弃 + 告警
6. **每次回复只执行第一个工具调用**；多调用需求由循环的后续轮次承载（系统提示词明确告知模型"一次一个"）

**结果消毒（P1-3 + P1-5 缓解）**：工具结果注入聊天前，`[[` → `⟦`、`]]` → `⟧`，并剥离任何 `[[TOOL` 字面量。这掐断"模型字面复述注入标记"的最常见路径；其余复述路径由 §3.5 argv 模式表与脚本执行确认兜底。

### 2.2 HTTP API（本地服务侧）

**认证（P0-2 修复，替代原 Origin/Referer 校验）**：

- ~~Origin/Referer 校验~~ **废除**——GM_xmlhttpRequest 由扩展后台发起，不携带页面 Origin；按字面实现主流程必卡死，放空则认证归零（本机任意进程与 DNS rebinding 均不受 Origin 约束）
- **Bridge Token**：服务端首启生成 `secrets.token_urlsafe(32)`，持久化于 `<用户主目录>\.yuanbao-bridge\token`（沙箱外，模型不可写）；每次启动读取复用（重启不换 token）。控制台打印。脚本首次运行弹输入框粘贴，`GM_setValue` 持久化，此后每请求携带 `X-Bridge-Token` 头
- **Host 头校验**：仅允许当前监听端口的 `127.0.0.1:<PORT>` / `localhost:<PORT>`（默认 8765，`YB_PORT` 可覆盖）——封死 DNS rebinding
- Token 校验用 `secrets.compare_digest`；失败 403 `token_invalid` + 审计日志（记录来源地址端口）

```jsonc
// POST /exec   (headers: X-Bridge-Token, Host 受校验)
// Request
{ "tool": "read_file", "args": {"path": "..."}, "confirm_token": null, "session_id": "s1" }
// Response 200
{ "ok": true, "result": "...", "need_confirm": false }
// Response 200（危险/脚本命令，首轮）
{ "ok": false, "need_confirm": true, "confirm_question": "完整原始命令（argv 全量展示，不截断）", "confirm_token": "..." }
// Response 4xx
{ "ok": false, "error": "...", "code": "token_invalid|bad_host|unknown_tool|invalid_args|invalid_json|path_outside_sandbox|cmd_not_allowed|bad_confirm_token|loop_depth_exceeded" }
```

**错误处理约定**（对应全局规范"严禁吞异常"）：
- 工具业务失败（文件不存在/超时/非零退出码）→ 200 + `{"ok": false, "error": "[code] msg"}`（模型可读可改道，不污染协议）
- 安全拒绝 → 403；未知工具/坏参数 → 400；熔断 → 429；JSON 解析失败 → 400
- 未捕获异常 → 500 + 全栈日志（服务端审计），客户端收通用错误
- **403 文案不回显沙箱根路径**（P2-5：不给逃逸尝试递地图）

**服务端熔断**：同一 session_id 在 300s 窗口内 >8 次 exec → 429（独立于脚本侧深度计数，双保险）。

**端点清单**：

| 端点 | 认证 | 返回 |
|---|---|---|
| GET /health | 免 Token（Host 校验保留） | `{ok, protocol_version}`——无沙箱根等敏感信息 |
| GET /config | Token | `{protocol_version, sandbox_roots, max_loop_depth, result_max_bytes, cmd_timeout_ms}`——脚本渲染系统提示词用（P2-1） |
| POST /exec | Token | 见上 |

### 2.3 工具清单

| tool | 参数 | 权限 | 说明 |
|---|---|---|---|
| read_file | `path` | 只读 | UTF-8/GBK 文本 ≤1MB；二进制 → `[binary file: N bytes, first 64 bytes hex: …]`（P2-4：不做全量 base64） |
| list_dir | `path` | 只读 | name/size/is_dir 排序列表 |
| write_file | `path, content` | 写 | 覆盖前 .trash 备份（时间戳+纳秒命名）；.trash 内部禁写；fsync 备份后才写目标 |
| run_cmd | `cmd` | 受控执行 | **argv 引擎**，见下 |

#### run_cmd argv 引擎（P0-1 修复，替代原"前缀白名单+元字符+违禁词"三层）

**原三层防御作废原因**（reviewer 实测复现）：白名单程序（git/python/npm/pip）本身就是任意代码执行原语——`git -c alias.x="!whoami" x`、`python -c "…"`、`pip install <pkg>`（PEP 517）、`npx <pkg>`、bash `$(...)` 全部不触发字符串层任何规则，静默执行。字符串形状防御对"程序自身即执行入口"的攻击面无效。

**新引擎，七条硬规则**：

1. **shell=False**：`Popen([resolved_exe, *argv_rest])`，绝不经 cmd.exe/bash；不存在 shell 元字符解释
2. **程序解析**：`shutil.which(program)` 实际解析，结果必须以 `.exe` 结尾——**.cmd/.bat/.com 批处理垫片一律拒绝**（顺带彻底移除 npm/npx/py；dir/type/echo/tree 为 cmd 内建无法 shell=False 执行，由 list_dir/read_file 工具覆盖）
3. **模式表**（程序 × 子命令/形态 三档：自动允许 / 需确认 / 硬拒）：

| 程序 | 自动允许 | 需浏览器确认 | 硬拒（即使带确认也不行） |
|---|---|---|---|
| git | `status log diff show branch --version --help`（只读子集） | `push pull reset fetch add commit stash` | `-c`、`config`、`--upload-pack`、`--receive-pack`、`--no-index`、`--exec` 及缩写形式、表外子命令 |
| python | `--version -V -h --help` | `<沙箱内脚本> [args]`——**每次执行必确认**（模型可能刚用 write_file 写了它：沙箱内写+白名单跑=任意执行，确认是唯一闸门） | `-c` `-m` `-i` `-`（stdin）、首参以 `-` 开头的其他形态 |
| node | `--version -v -h` | `<沙箱内脚本.js> [args]`——必确认 | `-e -p --eval -i -r --inspect`、表外形态 |
| pip | `list show freeze --version -V --help` | （无） | `install uninstall download wheel` 及一切表外（供应链执行） |
| findstr | 任意参数；**绝对路径参数必须落在沙箱内**；拒绝 `@` 前缀与 `/f:` `/g:`（从文件读列表/模式） | （无） | — |
| where | 任意 | （无） | — |

4. **严格分词器**：空白分词 + 双引号整 token 包裹；拒绝 `'`（Windows 下字面量，易 smuggle）、拒绝 `\"` 转义、拒绝引号后紧跟非空白字符、拒绝闭合引号前是反斜杠。**原始串层元字符黑名单保留为纵深防御**：`& | > < ` % ^ !` 及换行出现即拒（注意：`&` `'` 在 Windows 文件名合法，此为安全优先的可用性代价，路径含空格用双引号包裹即可）
5. **执行环境**：cwd=沙箱根[0]；超时 120s；超时后**直接调用** `taskkill /PID <pid> /T /F`（服务端内部调用，不走白名单）清进程树（P2-3：防孙进程残留）；stdout+stderr 合并截断 10KB；报告退出码
6. **git 危险 flag 任意位置扫描**（v2.1）：`-c`（精确）、`--upload-pack`、`--receive-pack`、`--exec-path`、`--output`、`--ext-diff`、`--textconv`、`--config-env`、`--git-dir`、`--work-tree`、`--namespace` 等出现在**任何参数位置**即拒——堵 `git diff/log/show --output=<沙箱外路径>` 与 `git fetch --upload-pack=<程序>` 两类绕过
7. **破坏性 git 操作拒绝**（v2.1）：`git stash drop/clear`、`git branch -D` 一律拒（数据丢失）；`git branch -d`（安全删除）放行

**确认弹窗内容**：完整原始命令（含全部 argv），**不截断**。

**write→run 链的处置**（reviewer 盲区问题 4 裁定）：写脚本再跑是本项目核心用例（"帮我写个脚本跑一下"），**保留**，接受"python/node 跑脚本每次确认"的摩擦。这是安全模型与可用性的明示权衡，不是疏漏。

### 2.4 系统提示词（Bootstrap 注入）

会话内由脚本提供浮层按钮"⚡注入系统提示词"手动触发 + 可选自动注入开关（新会话检测：URL hash 变化或空消息列表，两者皆中即触发，失败不影响手动）。提示词模板由脚本从 `/config` 拉取**真实沙箱根**后渲染（P2-1：模型不知道根路径会反复 403 烧深度）：

```
【系统提示：本地工具桥已连接】
你可以通过输出工具标记调用我电脑上的本地工具。格式（一次回复只调用一个工具）：
[[TOOL]] tool_name {"参数": "值"} [[/TOOL]]
可用工具：
- read_file {"path": "绝对路径"}    读取文本文件（≤1MB）
- list_dir {"path": "绝对路径"}     列出目录
- write_file {"path": "...", "content": "..."}  写文件（旧内容自动备份）
- run_cmd {"cmd": "命令"}          执行受控命令（git 只读操作/python 跑脚本/pip 查询等；
                                    python/node 运行脚本会弹出确认框，请告知用户留意）
你的文件操作范围（沙箱根）：<此处渲染 /config 返回的真实根目录列表>
调用后你会收到 [[TOOL_RESULT]]...[/TOOL_RESULT] 格式的结果。
需要时多次调用；不需要工具时正常回复，绝不输出 [[TOOL]] 标记。
示例：
[[TOOL]] list_dir {"path": "<沙箱根示例>"} [[/TOOL]]
```

### 2.5 协议版本

`PROTOCOL_VERSION = 1`，`/health` 返回。脚本与服务端 major 不一致时浮层警告。

---

## 3. 安全设计

### 3.1 威胁模型（v2 修正——按复审如实改写）

| 威胁 | 场景 | 缓解（如实） |
|---|---|---|
| 提示注入 → 执行（核心威胁） | 文件/网页内容藏 `[[TOOL]] run_cmd` 恶意指令 | 真正闸门 = **argv 模式表**（§2.3：-c/-m/config/install 等执行向量硬拒）+ **python/node 脚本执行必确认**（write→run 链唯一闸门）+ 结果消毒（§2.1）+ 循环上限。字符串层黑名单仅纵深防御 |
| 提示注入 → 复述（P1-5） | 模型在自己回复里复述注入的标记——字面合法的助手消息 | 结果消毒掐断"字面复制"主路径；复述构造的新命令仍受模式表约束；确认档兜底 |
| 本机恶意进程直连 /exec | 无 Origin 头概念，绕过任何 Origin 校验 | **Bridge Token**（共享密钥）+ 回环绑定。**边界声明**：Token 文件对同用户本机进程可读——Token 的真实作用是挡"无本地读权限"的攻击者（跨源网页、DNS rebinding、局域网），**不覆盖同用户本机进程**（该进程本就能执行任意命令，不构成额外提权） |
| DNS rebinding | 恶意域名解析到 127.0.0.1，同源请求打 /exec | **Host 头校验**（仅当前端口的 127.0.0.1/localhost）+ Token |
| 工具描述投毒 | 系统提示词被污染 | 提示词由脚本固定模板 + /config 渲染，不读取任何本地文件内容生成 |
| 误删/误覆盖 | 模型幻觉、路径算错 | .trash 备份 + 无删除工具 + fsync 顺序 + .trash 禁写 |
| 路径逃逸 | `..\`、junction、8.3、`\\?\`、尾点、ADS、保留名 | §3.2 recipe（写死）+ §4 测试矩阵逐项覆盖 |
| 审计缺失 | 出事后无法追溯 | §3.5 审计规格（允许与拒绝都记、存沙箱外） |

### 3.2 路径沙箱校验 recipe（P0-3 修复——写死算法，实现者不得自由发挥）

**输入预检**（对原始字符串，在任何规范化之前，命中即 403 `invalid_path`）：

1. 含 `\\?\`、`\\.\`、前导 `\\` 或 `//`（UNC/设备命名空间）
2. drive-relative 形态（`D:xxx`，冒号后无 `\` 或 `/`）——要求严格绝对路径（`PureWindowsPath(raw).is_absolute()` 必须为 True）
3. 任意路径组件以 `.` 或空格结尾（Win32 剥离尾点/尾空格 → 静默操作非预期文件）
4. 最终组件为 NTFS 保留名（CON PRN AUX NUL COM1-9 LPT1-9，大小写不敏感）
5. 路径中出现第二个冒号（NTFS ADS `file.txt:stream`）
6. 空串/非字符串
7. **`.git` 组件**（v2.1）：路径任一组件为 `.git`（大小写不敏感）即拒——堵"write_file 写 `.git/hooks/pre-commit` → `git commit` 自动执行"的 write→run 绕过确认链；同时防 `.git/config` 凭据外带

**规范化与判定**：

```python
resolved = os.path.realpath(raw)            # 解析 junction/符号链接/8.3/..（对已存在前缀有效）
# 逐根判定：任一根满足则通过
try:
    if os.path.commonpath([str(root), resolved]) == str(root): pass
except ValueError:
    return 403                               # commonpath 对异盘/畸形抛错 → 拒，禁止当"不存在"处理
```

**使用规则**：

- 后续一切 `open()/write_text()/mkdir()` **只用 resolved 结果**，绝不用原始字符串
- write_file 目标不存在时：realpath 解析已存在的父链；resolved 与 resolved.parent 都必须落在沙箱内
- `.trash` 目录：**读允许、写拒绝**（防先毁备份再毁原件）
- 备份命名 `<yyyymmdd-HHMMSS>-<monotonic_ns>-<原名>`（连环覆盖每版都保留）
- 备份顺序：copy2 → 打开备份文件 fsync → **之后才允许写目标**（写进实现，配测试）

**测试矩阵**（§4.2 强制覆盖，逐项打勾）：`..\` 穿越 ｜ `\\?\` ｜ UNC ｜ 8.3 短名（探测生成，不可生成则 skipif）｜ junction（`_winapi.CreateJunction`）｜ 大小写混写 ｜ 同级前缀陷阱（sandbox-evil）｜ drive-relative ｜ 尾点/尾空格 ｜ ADS ｜ 保留名 ｜ 相对路径 ｜ 空串

### 3.3 confirm token 机制

- 服务端**内存**存储：token → (过期时间戳, args_hash)，60s TTL，一次性（消费即删）
- args_hash = SHA256(tool + sort_keys(args))——**为命令 A 签发的 token 不能用于命令 B**（防换参重放）
- 脚本侧：pending confirm token 只存 JS 内存变量，**不落 GM_setValue**（P2-2）
- 确认弹窗展示完整原始命令（P0-1 修复项 4）

### 3.4 传输与认证

- 绑定 `127.0.0.1` only（绝不 0.0.0.0）
- Bridge Token + Host 校验（§2.2）——替代已废除的 Origin/Referer 校验
- Token 文件 `<主目录>\.yuanbao-bridge\token`：沙箱之外，write_file 无法触及（审计日志同理）

### 3.5 审计日志规格（P1-6 修复）

- 位置：`<主目录>\.yuanbao-bridge\audit.log`（沙箱外，模型不可篡改），RotatingFileHandler 1MB×3
- **记录范围**：允许的执行（工具/参数截断 200 字符/结果摘要/耗时/是否经确认）+ **被拒绝的请求**（403 越界、token 无效、命令被拒——含来源地址:端口与原因）+ confirm token 签发与核销
- run_cmd 参数截断上限 500 字符防日志膨胀

### 3.6 与同类方案对比定位

BrowserSkill / browser-mcp：Agent 驱动浏览器（方向相反）；本项目：网页里的模型驱动本地受控工具（方向 B 独有价值）。

---

## 3½. 对抗性复审自检点处置（v2 更新）

| # | 自检点 | 复审裁决 | v2 处置 |
|---|---|---|---|
| 1 | TOOL_RESULT 以用户身份回填 | P1（缓解够用） | 保留方案 + 结果消毒强化 |
| 2 | 回复完成检测依赖 DOM | P1 | 混合检测 + 90s 硬超时 + React 受控输入原生 setter 注入（§3.7） |
| 3 | 循环深度 8 | P1 | 保留固定 8 + 计数定义域写死（§1.1）+ 触顶可手动继续 |
| 4 | .trash 连环覆盖 | P1 | 时间戳+纳秒命名（每版保留）+ fsync 顺序 + .trash 禁写 |
| 5 | 系统提示词注入时机 | P1 | 浮层手动按钮为主 + 自动注入可选 |
| 6 | run_cmd 拼接拒绝覆盖度 | **P0**（即 P0-1） | 字符串防御整体作废 → argv 引擎（§2.3） |

### 3.7 客户端注入技术细则（P1-9，M2 最易翻车点，点名写死）

- 回填必须用 **原生 value setter + dispatch input 事件**（直接 `.value=` 不触发 React onChange，发送按钮不解锁，主流程无声卡死）：
  ```js
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; // 或 input
  setter.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  ```
- 完成信号检测：发送按钮恢复可用 / 停止按钮消失，且 MutationObserver 1.5s 无新节点 → 判定完成；90s 硬超时兜底
- GM_xmlhttpRequest：`timeout: 130000`（必须大于服务端 120s 上限）+ 显式 `ontimeout/onerror` → 超时按工具失败回填错误（P1-8）
- 发送失败降级：自动点击发送失败 → 浮层提示"请手动点击发送"，不静默丢结果

---

## 4. 实施计划

### 4.1 仓库结构

```
yuanbao-bridge/
├── RFC.md                          # 本文档
├── README.md                       # 安装与使用
├── server/
│   ├── app.py                      # FastAPI 入口（Token/Host 校验、审计）
│   ├── tools.py                    # 工具实现 + run_cmd argv 引擎
│   ├── security.py                 # 路径 recipe、token、熔断、审计
│   ├── config.py                   # 配置集中
│   └── requirements.txt
├── userscript/
│   ├── src/
│   │   ├── parser.js               # 纯函数：标记提取/消毒（Node 可测）
│   │   ├── bridge.js               # GM 请求/确认/注入/DOM 适配
│   │   └── header.js               # userscript 元数据头
│   ├── build.mjs                   # 拼接 src → yuanbao-bridge.user.js
│   └── yuanbao-bridge.user.js      # 构建产物（提交以方便直接安装）
├── tests/
│   ├── conftest.py                 # 临时沙箱 + token 目录隔离
│   ├── test_tools.py               # 工具单测 + write/trash 顺序
│   ├── test_security.py            # §3.2 矩阵 + token/熔断/认证
│   ├── test_server.py              # API 集成（TestClient）
│   └── parser.test.mjs             # 标记协议单测（node:test）
└── docs/INSTALL.md
```

### 4.2 测试策略

- **服务端单测**：§3.2 路径矩阵逐项打勾；§2.3 模式表每行（自动/确认/硬拒三档各至少一例）；token 生命周期（一次性/过期/换参）；熔断窗口
- **API 集成**：starlette TestClient（同步，不依赖 httpx ASGITransport 的版本坑）；Token/Host 403 路径；confirm 全流程（签发→确认→重放拒绝→换参拒绝）
- **协议单测**：parser.test.mjs 覆盖 §2.1 全部规则（完整标记/嵌套 [[/TOOL]] 在 JSON 字符串内/不完整标记/退化解析/消毒）
- **真实 E2E（人工验收项，M3）**：主流程 + **提示注入样本文件实测**（核心威胁不能只靠单测）+ write→run 确认弹窗实测

### 4.3 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| RFC v2 | 本文档 + P0 清零 | 复审 3×P0 全部处置 |
| M1 服务端 | server/* + 测试全绿 | pytest + node:test 全绿 |
| M2 脚本 | userscript src + build + parser 测试 | parser 测试绿 + 手动冒烟 |
| M3 E2E | 真实元宝页面人工验收 | §4.2 人工清单 |

### 4.4 提交序列

每个 commit 可独立验证：RFC v2 → config → security → tools → app → tests → userscript → docs。

---

## 5. 开放问题裁决（原 OQ + 复审盲区问题，无人值守模式下由作者裁定并记录理由）

| # | 问题 | 裁定 | 理由 |
|---|---|---|---|
| 盲区1 | run_cmd 真实用途清单 | §2.3 模式表（git 只读+确认档、python/node 沙箱脚本必确认、pip 只读查询、findstr/where 只读） | 从"写脚本→跑→看结果"核心用例反推；npm/npx 供应链执行整体移除 |
| 盲区2 | 沙箱默认目录 | 默认项目内 ./sandbox；`YB_SANDBOX_ROOTS` 环境变量配真实工作目录（**分号 `;` 分隔多根**，Windows PATH 分隔符）；系统提示词渲染真实根 | 403-弹窗-扩目录 UI 留 v2；配置文件方案零交互成本、可审计 |
| 盲区3 | 元宝自动发送风控 | 注入间隔可配置（默认 1.2s）+ 触发异常时降级"手动点击发送"浮层 | 无法无人值守实测风控；降级路径保证不 brick |
| 盲区4 | write→run 是否预期用例 | 是；python/node 跑脚本**每次确认** | 核心价值用例，确认摩擦可接受（复审同结论） |
| 盲区5 | 元宝上下文深度余量 | 深度 8 + 结果截断 32KB，均进 /config 可调 | 保守起步，实测后调参 |
| OQ1 | 回填身份 | 保留"用户消息"回填 + 消毒 | 复审判 P1 缓解够用 |
| OQ2 | 完成检测 | 混合 + 90s 硬超时 | §3.7 |
| OQ3 | 深度 8 | 固定可配 + 手动继续出口 | §1.1 |
| OQ4 | 多命令拼接 | 永久禁止（引擎层已无 shell） | §2.3 |
| OQ5 | .trash 保留 | 无限保留 + 手动清理 | 简单优先 |
| OQ6 | 大文件 | 32KB 截断 + 超限提示 | 可配置 |

---

## 6. 决策与权衡记录

| 决策 | 选项对比 | 结论 |
|---|---|---|
| argv 结构白名单 vs 字符串形状防御 | 复审实测后者可绕过 | argv 引擎（P0-1）；字符串黑名单降级为纵深防御 |
| Bridge Token vs Origin 校验 | Origin 对 GM 无效、对攻击者无意义 | Token + Host（P0-2） |
| realpath+commonpath recipe vs 朴素实现 | 朴素实现全部实测绕过 | recipe 写死进 §3.2（P0-3） |
| 工具业务错误 | 500 vs 200+ok:false | 200+ok:false（模型可改道） |
| 标记协议 vs function calling | 无 fc 可用 | 标记协议 + 括号匹配提取 + 消毒 |
| 回收站 vs unlink | 可恢复优先 | .trash + fsync 顺序 + 禁写保护 |
| localhost HTTP vs WebSocket | 简单优先 | HTTP + 130s 客户端超时 |
| 回环绑定 vs 0.0.0.0 | 安全优先 | 127.0.0.1 only |
| python/node 跑脚本 | 直接放行 vs 必确认 | 必确认（write→run 是任意执行链，确认是唯一闸门） |
| npm/npx | 留白名单+确认 vs 移除 | 移除（供应链执行是其设计目的） |

---

## 7. Tampermonkey 声明（最小化权限）

```
// @match        https://yuanbao.tencent.com/*
// @grant        GM_xmlhttpRequest     // 调用本地服务
// @grant        GM_getValue
// @grant        GM_setValue           // 仅存 Bridge Token 与开关
// @grant        GM_registerMenuCommand
// @connect      127.0.0.1             // P1-2：缺失会触发扩展连接确认页卡断主流程
// @connect      localhost
// @run-at       document-idle
// @noframes
```

不申请 cookies；confirm token 不落 GM 存储（P2-2）。

---

## 8. 复审请求（供后续复审人参考的重点）

v1 复审已完成的攻击面（勿重复）：run_cmd 三层防御绕过（已换 argv 引擎）、Origin/GM 行为矛盾（已换 Token）、路径校验算法缺失（已写死 recipe）、嵌套标记转义、循环计数定义域、.trash 自毁、审计篡改、客户端超时、React 注入。

后续复审请重点看：§2.3 模式表是否仍有执行向量遗漏（git flag 面、findstr 参数面）、§3.2 recipe 在非默认盘符/网络盘行为、parser 括号匹配的边界（深嵌套/畸形 JSON）、Token 文件权限（Windows ACL 默认值是否足够）。

---

## 9. 复审处置对照表（v1 复审 → v2 处置）

| 编号 | 内容 | 处置 |
|---|---|---|
| P0-1 | run_cmd 白名单即任意执行 | §2.3 argv 引擎（shell=False / .exe only / 模式表三档 / 严格分词 / taskkill）✅ |
| P0-2 | Origin 与 GM 矛盾 | §2.2 Bridge Token + Host 校验，Origin 废除 ✅ |
| P0-3 | 路径校验算法缺失 | §3.2 recipe 写死 + §4.2 矩阵 ✅ |
| P1-1 | 沙箱默认 vs 旗舰用例矛盾 | §5 盲区2：环境变量多根 + 提示词渲染真实根 ✅ |
| P1-2 | @connect 缺失 | §7 ✅ |
| P1-3 | 嵌套 [[/TOOL]] 转义 | §2.1 括号匹配提取 + 结果消毒 ✅ |
| P1-4 | 循环计数定义域 | §1.1 计数绑定手动发送 + 看门狗 ✅ |
| P1-5 | 模型复述注入 | §3.1 如实改写 + 消毒 + 模式表兜底 ✅ |
| P1-6 | 审计规格不全 | §3.5 沙箱外滚动日志 + 拒绝也记 ✅ |
| P1-7 | .trash 可被拆毁 | §3.2 禁写 + 时间戳命名 + fsync 顺序 ✅ |
| P1-8 | 客户端超时缺失 | §3.7 130s + ontimeout/onerror ✅ |
| P1-9 | React 注入竞态 | §3.7 原生 setter + 事件 + 硬超时 ✅ |
| P2-1 | 提示词含真实沙箱根 | §2.4 /config 渲染 ✅ |
| P2-2 | confirm token 不落 GM | §3.3 ✅ |
| P2-3 | 超时进程清理 | §2.3 taskkill /T /F ✅ |
| P2-4 | base64 语义 | §2.3 前 64 字节 hex 摘要 ✅ |
| P2-5 | 403 不回显沙箱根 | §2.2 ✅ |
| P2-6 | 文档硬字/编号错乱 | 全文重写修复 ✅ |
| H1 | git 危险 flag（任意参数位置） | §2.3 规则 6：`GIT_DENY_ARG_PREFIXES` 全参扫描 ✅（v2.1 自查） |
| H2 | `.git/hooks` 植入 → `git commit` 自动执行（绕确认） | §3.2 预检 7：`.git` 组件拒绝（读写皆禁） ✅（v2.1 自查） |
| H3 | `where /r` 递归枚举沙箱外目录 | §2.3 where 分支拒绝 `/r` 前缀 ✅（v2.1 自查） |
| H4 | `git stash drop/clear`、`branch -D` 数据丢失 | §2.3 规则 7 拒绝 ✅（v2.1 自查） |
| H5 | 用户粘贴含 `[[TOOL]]` 的文本被当调用执行 | 客户端仅解析助手侧：哨兵过滤 + user 气泡启发式 ✅（v2.1 自查） |
| H6 | 脚本自身点击发送触发"手动重置"，循环计数永不清零不增长 | `autoSending` 标记区分自动/手动 ✅（jsdom 测试发现并修复） |
| A1 | git 长选项缩写绕过（`--upl` / `--upload-pa`）→ 无确认执行 | §2.3 危险 flag 改双向前缀闭合判定（len≥4 前缀即拒） ✅（实现审计 P0-1） |
| A2 | 8.3 短名 `GIT~1` 绕过 `.git` 保护 → 写 hooks → commit 执行 | `validate_path` 对 **realpath 结果**再做 `.git` 组件判黑；create 父链同样 ✅（P0-2） |
| A3 | findstr 相对路径 `..\..\` 读沙箱外 | findstr 全部非开关参数按 cwd 解析后 `_within_roots` 校验；`/d:` 加入拒绝 ✅（P0-3） |
| A4 | `git --no-index` 读任意文件（含 Token 文件）；git 向上发现父仓库 | `--no-index`/`--exec` 入危险项；Popen 注入 `GIT_CEILING_DIRECTORIES`（=沙箱根父目录） ✅（P0-4/P1-1） |
| A5 | git 写操作（fetch/add/commit/stash）改动沙箱外父仓库 | 全部降为 **confirm 档**（完整命令可见） ✅（P1-1） |
| A6 | `/health` 未做 Host 校验 | health 端点补 Host 校验（403） ✅（P1-2） |
| A7 | 看门狗/90s 硬超时仅纸面 | 客户端实现：不完整标记超时（hardTimeoutMs）→ 丢弃 + 浮层告警 ✅（P1-3） |
| A8 | 助手消息判定用排除法，可能执行用户粘贴内容 | 新增 `assistantMessage` 正向选择器（配置后必须命中）；移除过宽 `[class*="self"]` ✅（P1-4） |
| A9 | Token 对同用户进程可读（RFC 措辞失实）；审计可换行注入；busy 未置位 | §3.1 如实改写；审计字段转义 + 记录成功目标；执行期 `busy=true` 串行化 ✅（P1-5/6/7） |
| A10 | confirm token 跨 session 复用 | args_hash 绑定 `tool::session_id`；跨会话重放 403 ✅（P2） |
| A11 | `findstr /s` 隐式递归跟随 junction/symlink 读沙箱外（含 Token 文件） | `/s` 入拒绝开关；开关判定收紧为 `^/[A-Za-z]`（`//server/share` 按路径校验） ✅（终验新 P0） |
| A12 | `/docs`、`/openapi.json`、`/redoc` 无鉴权无 Host 校验 | FastAPI `docs_url/redoc_url/openapi_url=None` 全部关闭 ✅（终验 P2） |
| A13 | chunked body 绕过 CL 限制；health 拒绝未审计；`git -F` 读沙箱外；`pip --path` 越界枚举 | `/exec` 读原始 body 后二次限长 413；health 拒绝审计；`-f`/`--file` 入拒；pip `--path/--target` 入拒 ✅（终验 P2） |
| A14 | `git commit -F<path>` 附着式短选项（含 `-aF<path>`）绕过 `-F` 精确匹配 | 短选项簇语义扫描（危险字母 c/C/f/F；遇取值字母 m/S/t… 断尾防误伤 `-mfix`） ✅（定向终验 P1） |
| A15 | M3 前无法在不登录元宝时验证链路 | 本地 `/mock` 聊天页（仅回环、Host 校验），脚本 `@match` 该页，可端到端预检 ✅（测试辅助） |
| A16 | 现场症状：注入后元宝仍答"独立环境/看不到本机路径"——提示词未达模型 | 一键自检（Token/服务/输入框/发送按钮/注入状态）+ 发送结果校验（1.8s 残留警告）+ 注入状态跟踪与"每会话必注入"提示 + 提示词标注系统级 ✅（v0.2.4） |

*END OF RFC v2*
