# 安装指南（Windows 10+）

> **v0.5.0 新架构**：本地控制器 + Node 24 桥（8766）+ `userscript/dist/yuanbao-local-agent.user.js`。
> 下面第 1–3 步为新架构；文末“旧版 v0.4 / Python legacy”保留原 Python 沙箱方案。

## 新架构前置条件

| 组件 | 要求 |
|---|---|
| Node.js | 24+（`node --version`） |
| 浏览器 | Chrome / Edge + Tampermonkey |
| 终端 | PowerShell 5.1+（`run_shell` 使用） |
| 可选 | `rg`（ripgrep）在 PATH；缺失时 grep 自动回退 Node 扫描 |

## 第 1 步：初始化并启动 Node 桥

```powershell
cd C:\Users\wumingxin\yuanbao-bridge
npm run init:agent       # 生成 %USERPROFILE%\.yuanbao-local-agent-v4\config.v4.json 与 token
npm run serve:agent      # 监听 127.0.0.1:8766，控制台打印 Token
```

默认 `risk.mode = "full"`：本机任意合法路径可读写、可运行 Shell；写前快照、审计、`/rollback` 可用。切换工作区用面板“工作区”按钮（只影响相对路径基准，不阻断绝对路径）。

## 第 2 步：安装新油猴脚本

1. Tampermonkey → 新建脚本 → 粘贴 `userscript/dist/yuanbao-local-agent.user.js` 全文 → 保存。
2. 首次访问 `https://yuanbao.tencent.com` 会提示 Token；粘贴第 1 步控制台打印的值。
3. 菜单可设置 Node 桥地址（默认 `http://127.0.0.1:8766`）、Agent 模式、所有消息交给 Agent。

> 旧 `userscript/yuanbao-bridge.user.js` 仍只连 Python 8765；不要把它指向 Node 8766。

## 第 3 步：使用

在元宝聊天框直接输入：

```text
列出当前目录
读取 README.md 并总结
读取 demo.txt，提取关键信息，写入 summary.txt
找到 demo.ts 里的 foo 改成 bar
运行 node demo.js
```

右侧 **Yuanbao Local Agent** 面板显示任务状态、工具步骤、错误与结果；可用“停止/重试/显示原始协议/工作区/自检”。内部提示会作为聊天消息出现，折叠为尽力而为；**以面板和实际文件为准**。

真实元宝验收（专用 profile，首次需登录）：

```powershell
node scripts/live-agent.mjs
```

---

# 旧版 v0.4 / Python legacy

## 前置条件

| 组件 | 要求 | 检查命令 |
|---|---|---|
| Python | 3.11+ | `python --version` |
| 浏览器 | Chrome / Edge（Chromium 125+） | — |
| Tampermonkey | 任一版本（Chrome/Edge 商店） | 扩展栏有图标 |

## 第 1 步：安装并启动本地服务

```powershell
cd C:\Users\wumingxin\yuanbao-bridge

# 首次：创建虚拟环境并装依赖
python -m venv venv
.\venv\Scripts\python.exe -m pip install -r server\requirements.txt

# 配置沙箱目录（你允许 AI 读写的目录；多个用分号分隔）
$env:YB_SANDBOX_ROOTS = "D:\work;D:\notes"

# 启动
.\venv\Scripts\python.exe -m server.app
```

启动成功后控制台会打印：

```
监听:   http://127.0.0.1:<YB_PORT，默认8765>
沙箱:   ['D:\\work', 'D:\\notes']
Token:  已生成/复用于 C:\Users\wumingxin\.yuanbao-bridge\token
        值: <64位随机串>
```

**复制这个 Token**，第 3 步要用。Token 持久化在 `~\.yuanbao-bridge\token`，重启服务不变。

> 安全提示：不要把 Token 发到任何聊天/网页里；它等于你本机的工具调用密码。

## 第 2 步：安装油猴脚本

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（Chrome 商店常打不开时用 Edge 附加组件商店）
2. 打开脚本管理器 → 新建脚本 → 粘贴 `userscript/yuanbao-bridge.user.js` 全文 → Ctrl+S 保存
   - 或：把该文件拖进浏览器窗口，Tampermonkey 会弹出安装页
3. 首次访问 https://yuanbao.tencent.com 时，脚本会弹输入框：**粘贴第 1 步的 Token**
4. 若未弹出：油猴图标 → 本脚本 → 菜单 → "设置 Bridge Token"

## 第 3 步：使用本地 Agent

刷新元宝页面后，右下角出现 **本地 Agent** 面板；默认勾选“接管本地文件任务”，选择你已授权的工作区。**不需要先注入提示词。**

在元宝输入框发送，或点击面板“执行输入框任务”：

```text
列出当前目录
读取 README.md
写入 demo.txt，内容为：你好，本地 Agent
读取 task-input.txt，提取订单编号并计算合计，写入 task-output.txt
读取 README.md 并总结
```

- 明确的列目录、读文件、写入内容由桥接器直接执行，元宝即使回答“无法访问本机”也不影响实际文件结果。
- **内容处理任务**：桥接器在本地读取源文件，只把内容与指令发给元宝生成正文，再在本地写入并逐字读回核验；不要求元宝调用工具。
- **读取并总结**：桥接器本地读取文件，元宝只返回总结正文，不修改本地文件。
- 其他复杂任务会尝试 `[[TOOL]]` 协议回退；真实元宝当前模型可能使用自己的云端沙箱并忽略协议，此时桥会明确暂停，不伪报成功。
- 写入保留正文换行和空白，成功后额外读取并比较内容；以面板“读回核验通过”为准。
- 相对路径基于所选工作区；带空格的路径请加引号，例如 `读取 "my notes.txt"`。
- 文件内容与路径会发送给元宝云端用于推理，仅使用你愿意分享给元宝的目录和文件；Bridge Token 不会放进对话。

## 第 4 步：验证

先用专用测试目录执行 `写入 demo.txt，内容为：第一版`，再写入第二版：确认文件内容、面板核验结果以及 `.trash/` 中的旧版备份。点击“停止”会停止后续调用和回填，但不回滚已完成的写入，也不终止已提交的命令。

开发者可运行 `node scripts/browser-smoke.mjs`：自动启动独立本地服务、临时沙箱和独立 Edge profile，验证真实文件读写；不会使用你的登录会话。其模型回复是测试 stub，不代表真实元宝模型验收。

真实元宝验收需显式授权：`node scripts/browser-smoke.mjs --live-yuanbao --headful`。脚本只创建临时虚构订单文件，首次需在弹出的独立 Edge 窗口自行登录；登录状态保存在专用测试 profile `%LOCALAPPDATA%\yb-browser-live\edge-profile`，不读取日常浏览器。验收会检查模型真实读取随机编号、计算金额、写入输出并读回核验。

## 权限与安全模型

| 门槛 | 行为 |
|---|---|
| 目录 | 只允许 `YB_SANDBOX_ROOTS` 内的路径；越界 403 |
| 命令 | 模式表内才执行；`python/node` 跑脚本弹**确认框**（完整命令可见） |
| 写文件 | 覆盖前自动备份到沙箱根下 `.trash/`；`.trash` 不可写 |
| 审计 | `~\.yuanbao-bridge\audit.log`（允许与拒绝都记录） |
| 熔断 | Agent 每个任务最多 8 次工具操作（含写后读回）；到限后暂停，检查记录再开始下一条任务；旧标记模式保留回填上限 |

## 常见问题

**Q: 注入提示词后，元宝仍回复"我运行在独立环境 / 看不到您的本机路径 / 请上传文件"**
这**不能证明模型没收到提示词**：普通聊天里的说明没有 system prompt 的优先级，模型可能收到但仍不遵循。v0.4.0 起：
1. 重新安装 `userscript/yuanbao-bridge.user.js` 的 v0.4.0 构建产物，并刷新页面；仅修改本地文件不会更新已经安装的油猴副本。
2. 确认右下角“接管本地文件任务”开启，点“自检”检查服务、Token、输入框、发送按钮和工作区。
3. 先用 `列出当前目录` 和 `写入 demo.txt，内容为：你好` 检查真实执行记录，不要以元宝的口头回复作为唯一判断。
4. 需要模型处理内容时，用“读取 in.txt，提取…，写入 out.txt”或“读取 in.txt 并总结”。这两类由本地桥读取、元宝只生成正文，已在真实元宝模型上验收通过。
5. 其他复杂任务若显示“元宝未调用工具”，说明模型使用了它自己的云端沙箱而没有遵循本地协议；桥接器不会无限重试，也不会伪报文件已修改。
6. “发送可能未成功”表示桥接文本仍留在输入框，可以手动点击发送；脚本会保留当前任务，不会重跑已完成写入。
7. 不想接管聊天输入时可关闭 Agent 模式，旧的“注入系统提示词并发送”菜单仍保留，但这只是工具说明，不是真正的系统指令。

**Q: 浮层显示"找不到输入框"**
元宝 DOM 改版。先点油猴菜单 **“调试：打印候选元素”**，F12 控制台查看命中情况，再修改 `userscript/src/bridge.js` 的 `DEFAULTS.selectors`，构建并重新安装脚本。当前适配以 `.ql-editor[contenteditable="true"]` 和 `#yuanbao-send-btn` 为优先候选；发送控件是 DIV，禁用状态需要检查 class / `aria-disabled`，不能只看原生 `disabled`。

**Q: 结果出现时我正在写下一条消息**
脚本不会覆盖草稿，结果保留在执行记录。清空或另存草稿后点“继续”，只补发已保存结果，不重新执行本地工具。换会话、切换工作区或“停止”都会使旧任务失效。

**Q: Token 无效 / 每次都被拒**
服务端重启不会换 Token；确认真实值：`type %USERPROFILE%\.yuanbao-bridge\token`。重新在菜单里粘贴。

**Q: `git push` 没有弹确认就直接失败？**
`git push` 会弹浏览器确认框；如果你点了"取消"，结果就是"用户拒绝执行"。确认前请看清完整命令。

**Q: 我常用的命令被拒了**
把命令贴进 Issue；白名单在 `server/config.py` 的 `CMD_PATTERNS` 按"程序 × 子命令"分级维护，默认拒绝是设计原则。

**Q: 元宝页面提示跨域 / 连接失败**
确认本地服务在跑；Tampermonkey 首次连接 127.0.0.1 可能弹"允许连接到本机"确认页，点允许。

## 卸载

1. 删除油猴脚本；2. 停掉本地服务；3. 可选：删除 `%USERPROFILE%\.yuanbao-bridge`（Token 与审计日志）；4. 可选：删除 `%LOCALAPPDATA%\yb-browser-live`（真实元宝验收的专用独立 profile 与登录状态）。
