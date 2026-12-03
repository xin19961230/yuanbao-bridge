# Changelog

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
