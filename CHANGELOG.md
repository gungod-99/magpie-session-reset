# 变更记录

## 0.6.0 — 2026-12-11

参考 `@magpie-community/page-fingerprint` 的官方 Magpie 视觉规范与 `page.service` 架构，重构插件界面并新增分页历史与日志管理：

- **紧凑原生 Magpie 双栏界面**：移除占空间的 24px 大标题与巨型卡片，改为顶部三标签（`规则配置` / `历史与日志` / `关于`）+ 右侧连接状态指示与刷新按钮；左侧紧凑供应商列表（46px 行高、实时搜索、一键勾选、轮数标签与悬停移除），右侧 316px 规则设置面板（实时分段步长预览、Magpie 药丸滑动开关与底部保存栏）。
- **自动排除已关闭供应商（`service.js`）**：采用 Magpie 官方 `page.service` 本地回环服务架构（默认端口 `3489`，可通过插件选项 `port` 自定义，支持 `magpie web` 远程代理与单进程随机 Bearer Token 校验），直接从本机 Magpie 网关 `GET /v1/models` 聚合当前**已开启**的供应商及其模型数与 `Responses` 协议标识。
- **分页历史与诊断日志（`hooks.js` + `lib/store.js`）**：新增 Bun 侧非侵入式观察钩子，自动将滚动归档、错误及诊断统计写入 `~/.config/magpie/session-reset/events.jsonl`（绝不保存正文、工具参数或 API Key）；支持按类型/供应商筛选、点击展开详细指标（Epoch、模型/用户轮次前后对比、归档数、缓存命中率、耗时）、单条删除、批量清空以及 `10 / 20 / 50 条/页` 分页浏览。
- **离线回归扩充**：新增 `service.test.js`，全套 4 个测试文件共 73 项测试、604 次断言全部通过。

## 0.5.0 — 2026-12-11

项目正式更名为 **`magpie-session-reset`**（原名 `xingchi-session-reset`，仓库 `gungod-99/magpie-session-reset`），面向多中转站 Responses 流量提供无损分段滚动与长会话保护：

- **项目与仓库去单一中转站命名**：包名改为 `magpie-session-reset`，归档格式升级为 `magpie-session-reset/history-v5`，默认配置改为空 `rules: []`（由插件页面按需选择供应商），同时完整向后兼容读取与迁移旧版 `xingchi-session-reset` 的 `history-v4` / `history-v1` / `continuation-v1` / `history-v2` / `history-v3` 归档、旧续接策略和旧版 `providers`/`all` 选项。
- **分段 Epoch 稳定归档（提示词缓存大幅优化）**：从逐轮滑动切分升级为确定性无状态 Epoch 分段（默认 80/24 下每 55 轮一个分段）。同一分段内归档前缀字节级不变，搭配确定性按 Epoch 轮换的 `prompt_cache_key`（Epoch 0 保持原值，Epoch ≥ 1 派生 `-e1`/`-e2`），在重置会话键的同时显著提升长会话缓存命中率。
- **双维度轮次上限保护**：同时约束模型输出项数与用户消息轮次，并保守统计 `mcp_approval_request` 及 `dropReasoning: false` 时保留的推理摘要项，避免用户轮次或推理条目触发上游限制。
- **修复多项边界缺陷**：
  - 修复 `mcp_approval_request` 与 `mcp_approval_response` 在滚动边界可能被拆成孤立项的问题。
  - 修复续接策略 `developer` 消息被插入到开头 `system` 消息之前的问题。
  - 修复 `dropReasoning: false` 时推理摘要与紧邻模型输出可能被拆分到归档两侧的问题。
  - 同一请求周期内 `onRequest` 与 `onProvider` 通过 `ctx.state` 检测相同规则跳过重复序列化，降低大历史 CPU 延迟；跨供应商故障切换时仍按新规则重跑；新增 `magpie/<provider>/<model>` 前缀匹配。
- **多中转站实测验收**：完成 Chat（`ai-chatflowsai`）、星驰（`xingchiapi`）、Omni（`omni`）三大中转站的真实 Codex CLI + 本地 Magpie 网关实测，详见 `docs/验证报告.md`。

## 安装与更新说明修正 — 2026-12-08

- 推荐 GitHub 安装来源改为 `#main`，使插件列表的更新按钮跟随分支新提交；固定版本标签仅用于复现指定版本。
- 说明 `v0.4.0` 附注标签对象 `37f7ac4` 与代码提交 `9810273` 被部分 Magpie 版本直接比较导致的更新误报，补充保留规则和启停设置的一次性迁移命令。

## 0.4.0 — 2026-12-08

- 将有限续接检查点改为 `history-v4` 完整文字历史归档，按原始顺序保留用户要求、助手正文、工具名称、调用参数、完整结果和完成凭据。
- 增加 Magpie「会话历史保护」页面与多供应商独立 `rules` 配置。

## 0.3.1 — 2026-12-01

- 修复旧 `history-v1` 归档指令提升、过期引用误报和数组形式失败计划误采信问题。

## 0.2.0 — 2026-11-27

- 在模型输出项达到阈值时将较早记录转换为 `history-v1` JSON 归档，保留近期原生工具配对。
