# dsh-cache-guard-xq

会话级 prompt-cache 预警。已知分类零模型调用；未知情况调备用模型复核。

## 安装

```bash
dsh plugin add dsh-cache-guard-xq
```

需要 DSH `^0.3.0-rc.4`。改动 Host 或 client 后需完全重启 DSH。

## 功能
- 配置页：全局开关、高灵敏度、取消后续、备用模型下拉(动态模型列表)+连通性测试(仅"hi"/8token/不进会话)、禁用工作区。
- 会话顶部页签：本会话预警开/关(存插件状态文件)、手动检验(调备用模型分析→生成报告)。
- 分类：unavoidable(冷启动/压缩/闲置 白名单)、avoidable(图片卸载/注入变化 弹警告+规避)、suspicious(报警+取消)、unknown(模型分析后登记)。

## 数据与隐私
- 报告、状态、诊断日志默认写入 `<DSH_HOME>/cache-guard/`（DSH_HOME 默认 `~/.dsh`）。
- 可用环境变量覆盖：`DSH_CACHE_GUARD_DIR`（数据根目录）、`DSH_HOME`（DSH 家目录）。
- **手动检验会把该会话的统计、系统提示版本证据与差异摘要发送给你配置的备用模型提供方**，用于复核结论。发送前会去掉会话 ID 与本机日志路径，但系统提示差异仍可能包含档案内容。
- 备用模型默认为空；留空时手动检验只生成本地规则分析，不调用任何外部模型。配置下拉列出当前 DSH 已接入的提供方与模型，可自行选择。

## HTTP endpoints (host, 仅监听本机 127.0.0.1)
- GET/POST /api/cache-guard/listModels
- POST /api/cache-guard/testModel {provider?,model?}
- POST /api/cache-guard/getSessionEnabled {sessionId}
- POST /api/cache-guard/setSessionEnabled {sessionId,enabled}
- POST /api/cache-guard/inspectSession {sessionId,minutes?,provider?,model?}
- GET /api/cache-guard/alertHistory
- GET /api/cache-guard/pendingAlerts
- POST /api/cache-guard/openReportDir

## 阈值（未缓存 token 数，按上下文分档）
普通模式：<=10万:8万 / <=20万:18万 / <=40万:22万 / <=60万:35万 / >60万:45万
高灵敏度（普通阈值 × 0.6）：<=10万:4.8万 / <=20万:10.8万 / <=40万:13.2万 / <=60万:21万 / >60万:27万

Host 与 client 改动均需完全重启 DSH。
