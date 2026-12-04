# 安装指南（Windows 10+）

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

## 第 3 步：注入系统提示词

在元宝页面 → 油猴菜单 → **"注入系统提示词并发送"**。

脚本会向当前对话发送一段说明（含你的真实沙箱根路径），元宝模型随即知道可以调用哪些工具。

> 想每次新会话自动注入：菜单 → "开启自动注入"。

## 第 4 步：验证

在元宝聊天框输入：

```
列出 D:\work 下的文件
```

预期：元宝回复中输出 `[[TOOL]] list_dir {"path": "D:\\work"} [[/TOOL]]`，浮层显示"调用工具: list_dir"，随后结果自动回填，元宝基于结果回答。

## 权限与安全模型

| 门槛 | 行为 |
|---|---|
| 目录 | 只允许 `YB_SANDBOX_ROOTS` 内的路径；越界 403 |
| 命令 | 模式表内才执行；`python/node` 跑脚本弹**确认框**（完整命令可见） |
| 写文件 | 覆盖前自动备份到沙箱根下 `.trash/`；`.trash` 不可写 |
| 审计 | `~\.yuanbao-bridge\audit.log`（允许与拒绝都记录） |
| 熔断 | 自动回填每轮 +1，超 8 轮硬停，浮层可手动"继续" |

## 常见问题

**Q: 注入提示词后，元宝仍回复"我运行在独立环境 / 看不到您的本机路径 / 请上传文件"**
说明模型**没有收到桥接协议**（它只看到你的普通问题）。按顺序排查：
1. 页面右下角是否有"⚡ Yuanbao Bridge 就绪"浮层？没有 → 脚本未运行（检查油猴启用状态与脚本 @match）。
2. 油猴菜单 → **"一键自检"**：会逐项显示 Token / 服务 / 输入框 / 发送按钮 / 是否已注入。
3. **每个新会话都必须重新注入**（注入只是当前对话里的一条消息，新开对话/刷新即失效）。菜单 → "注入系统提示词并发送"；想省事可开"自动注入"（每次打开页面自动注入一次）。
4. 若浮层出现"⚠ 发送可能未成功：文本仍留在输入框"：说明发送按钮选择器没命中——请手动点击发送，并按下面 Q 校准选择器。

**Q: 浮层显示"找不到输入框"**
元宝 DOM 改版。先点油猴菜单 **"调试：打印候选元素"**，F12 控制台查看各选择器命中数；随后在元宝页面控制台执行（示例）：

```js
GM_setValue('yb_cfg', { selectors: {
  assistantMessage: '[class*="markdown"]',   // 助手气泡的真实 class 片段
  input: 'textarea',
  sendButton: 'button[type="submit"]'
} });
```

刷新页面生效；详细选择器在 `userscript/src/bridge.js` 的 `DEFAULTS.selectors`（改源码需 `npm run build` 重装脚本）。

**Q: Token 无效 / 每次都被拒**
服务端重启不会换 Token；确认真实值：`type %USERPROFILE%\.yuanbao-bridge\token`。重新在菜单里粘贴。

**Q: `git push` 没有弹确认就直接失败？**
`git push` 会弹浏览器确认框；如果你点了"取消"，结果就是"用户拒绝执行"。确认前请看清完整命令。

**Q: 我常用的命令被拒了**
把命令贴进 Issue；白名单在 `server/config.py` 的 `CMD_PATTERNS` 按"程序 × 子命令"分级维护，默认拒绝是设计原则。

**Q: 元宝页面提示跨域 / 连接失败**
确认本地服务在跑；Tampermonkey 首次连接 127.0.0.1 可能弹"允许连接到本机"确认页，点允许。

## 卸载

1. 删除油猴脚本；2. 停掉本地服务；3. 可选：删除 `%USERPROFILE%\.yuanbao-bridge`（Token 与审计日志）。
