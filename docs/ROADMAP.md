# Roadmap（v2+，非 MVP）

> MVP 已交付：见 RFC v2.2 与 README。以下为审计与实现期间识别、但明确排除出 MVP 的增强项。

## 安全增强

| 项 | 动机 | 方向 |
|---|---|---|
| Token 换 HMAC 签名 | 当前 token 文件对同用户进程可读（已声明排除项） | 每请求 HMAC-SHA256(nonce+body)，密钥 DPAPI 加密存储 |
| 请求体大小限制 | FastAPI 全量 JSON 解析；超大 content 可占内存 | ASGI 层 Content-Length 上限（2MB+余量） |
| 确认框改为非阻塞模态 | 原生 `confirm()` 会冻结页面；且无法展示 diff/高亮 | 自绘面板，展示命令 + 沙箱影响面 |
| 403 可申请扩目录 | 目前越界只能报错 | 浮层"将 <路径> 加入白名单？"→ 写回配置（二次确认） |
| `git` 子命令白名单化 | 当前"子命令×flag"双层防御，新增 flag 面需人工补 | 改为 `(子命令, 允许 flag 集)` 枚举，未知 flag 一律拒 |
| 沙箱内链接策略 | junction/symlink 可把沙箱"扩大"到外部；文件工具已按 realpath 拒绝，`findstr /s` 已禁 | 启动时扫描沙箱内 junction/symlink 并告警（或要求显式白名单） |

## 功能

| 项 | 说明 |
|---|---|
| 多浏览器 | Firefox/Greasemonkey 适配（GM API 差异层） |
| 多沙箱根 UI | 目前靠 `YB_SANDBOX_ROOTS` 环境变量；加配置文件 + 热载 |
| `/config` 下发工具清单 | 系统提示词由服务端工具注册表渲染，消除模板漂移 |
| 审计日志查看器 | 本地 `GET /audit`（Token 保护）+ 简单 UI |
| 结果分片 | >32KB 结果按需分片回填（当前截断） |
| DOM 快照回归 | 用真实元宝页面 DOM 快照做离线选择器回归测试 |

## 已做但值得继续观察

- 客户端"仅助手消息"判定：`assistantMessage` 正向选择器仍需真实页面校准
- `completeQuietMs` / `hardTimeoutMs` / `autoSendDelayMs` 默认值基于经验，M3 实测后调参
- 风控：自动回填频率可能触发元宝限流；已提供手动发送降级，需真实环境观察
