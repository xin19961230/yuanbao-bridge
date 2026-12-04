# Changelog

## v0.5.0 — 2026-12-04（本地控制器架构）

- **架构反转**：Node 24 桥（8766）拥有 Agent 循环；元宝只输出内容或动作 JSON，不再要求 `[[TOOL]]`
- 新增 `bridge/`：鉴权、路径策略、8 个编码工具（含 move/delete）、快照、Shell、任务状态机、模型通道单飞、心跳/取消、事件长轮询
- 新增 `userscript/agent/` 与新构建产物：用户发送拦截、内部提示发送、锚点/右边界捕获、时间线面板、clientTaskId 持久化、草稿保护
- 新 RFC `docs/rfc-0002-yuanbao-local-agent-v4.md`：五轮独立复审 **P0=0**
- 真实元宝验收：随机订单内容处理、`foo→bar` 开放动作循环、`node demo.js` Shell，三条闭环通过
- 测试：新架构 44 项；旧 Node 91 项；Python legacy 212 项
- 未完成：`move_file`/`delete_file`/后台 `shell_job`/guarded 审批/文档读取/完整卡片折叠

## v0.2.5 — 2026-12-04

- **端口可配置**：`YB_PORT` 环境变量（默认 8765）；Host 校验按当前端口动态生成
- 脚本菜单新增 **"设置服务地址"**（端口变更后同步脚本侧）；mock 页 `@match` 去掉端口（Chromium 匹配模式忽略端口）
- 文档同步（README/INSTALL/ACCEPTANCE/RFC）；新增自定义端口测试
- 测试：pytest 212 项；node 30 项

## v0.2.4 — 2026-12-04（现场问题驱动）

### 诊断与可用性
- 现场症状：注入后元宝仍回复"独立环境 /data/workspace，看不到本机路径" → 定位为**提示词未达模型**（新会话未重注入 / 脚本未运行 / 发送失败）
- 新增油猴菜单 **"一键自检"**：Token / 服务 / 输入框 / 发送按钮 / 本页注入状态逐项显示
- 新增**发送结果校验**：1.8s 后文本仍在输入框 → 浮层警告"发送可能未成功"
- 注入状态跟踪（`bootstrapInjectedAt`）与启动提示强化："每个新会话都要注入"
- 系统提示词标注"系统级指令"；`window.__YB__` 暴露自检/注入钩子（不含 Token）
- 测试：node 30 项（+3：自检 / 注入 / 发送校验）

## v0.2.3 — 2026-12-04

### 终验（独立复现）
- 原 4×P0 全部实测闭环（git 缩写、8.3 短名、findstr 相对穿越、--no-index/父仓库）
- 终验发现新 P0：`findstr /s` 隐式递归跟随 junction 读沙箱外（含 Token）→ 已修复（拒绝 `/s` + 开关判定收紧）
- P2：关闭 `/docs` 等无鉴权端点、chunked body 上限、health 拒绝审计、git `-F/--file`、pip `--path/--target`
- 客户端：执行签名 30s 去重（防虚拟列表重渲染重复执行）
- 弹窗展示消毒（零宽/控制字符转义，防视觉伪装）；`GIT_EDITOR/GIT_PAGER` 非交互化 + `--edit-description` 拒绝（防编辑器挂起）
- 定向终验 P1：`git commit -F<path>` 附着式短选项 → 短选项簇语义扫描（`-aF<path>`、`-c<cfg>` 一并拦截，`-mfix` 不误伤）
- 新增本地 `/mock` 聊天页：不登录元宝即可端到端预检脚本⇄服务链路（仅回环）
- 测试：pytest 211 项；node 27 项

## v0.2.2 — 2026-12-04

### 安全（实现层审计 P0/P1 清零）
- **P0-1** git 长选项缩写绕过（`--upl`/`--upload-pa`）→ 双向前缀闭合拒绝
- **P0-2** 8.3 短名 `GIT~1` 绕过 `.git` 保护 → realpath 后组件判黑
- **P0-3** `findstr` 相对路径穿越 → 全部非开关参数按 cwd 校验
- **P0-4** `git --no-index` 读沙箱外 / 父仓库发现 → 拒绝 + `GIT_CEILING_DIRECTORIES`
- **P1** `/health` Host 校验、看门狗硬超时、assistantMessage 正向选择、审计转义与目标记录、`busy` 串行化、confirm token 绑定 session
- 资源边界：请求体 413、写入 2MB、目录列表 500 条、stdin=DEVNULL 防挂起

### 测试
- pytest 193 项；node 25 项（parser 14 + jsdom 11）；新增 fuzz（20k parser / 5k path / 5k tokenizer）零崩溃

### 文档
- RFC v2.2 审计处置表（A1–A10）、ROADMAP、ACCEPTANCE 增补、INSTALL 选择器校准

## v0.2.1 — 2026-12-04

- jsdom 行为测试（自动回填/确认/循环上限/看门狗/流式）
- 修复：循环计数被自身点击重置、未完成流式调用被永久标记
- 加固：`where /r`、`git stash drop/clear`、`git branch -D`、`.git` 组件保护

## v0.2.0 — 2026-12-03（RFC v2 全量重写）

- 安全架构换代：argv 引擎（shell=False/模式表/严格分词/taskkill）、Bridge Token + Host 校验、路径 recipe（预检→realpath→commonpath）
- 服务端 142 项测试；油猴脚本首发（parser + bridge + build）

## v0.1.0 — 2026-12-03

- RFC v1（设计层对抗复审 3×P0 + 9×P1 + 6×P2）
