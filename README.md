# 会话历史保护 · Magpie 插件 (`magpie-session-reset`)

[![Tests](https://github.com/gungod-99/magpie-session-reset/actions/workflows/test.yml/badge.svg)](https://github.com/gungod-99/magpie-session-reset/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/gungod-99/magpie-session-reset)](https://github.com/gungod-99/magpie-session-reset/releases/latest)
[![Magpie Plugin](https://img.shields.io/badge/Magpie-plugin-blue)](https://usemagpie.ai/docs/plugins)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Magpie 多中转站 Responses 中间件与配置页面**，包名 `magpie-session-reset`（原名 `xingchi-session-reset`），版本 **0.5.0**。适用于任何存在单会话轮次上限（如 100 轮模型回复限制或用户轮次限制）的 Responses 中转站（已实测适配 Chat、星驰、Omni 等多家供应商），在接近上限时按分段 Epoch 无损滚动归档较早历史，保留完整上下文、工具参数与结果、任务顺序以及分段内高提示词缓存命中率，让长对话持续工作而无需频繁 `/new`。

在 Magpie 的 **会话历史保护** 页面选择任意已配置的供应商，分别设置触发轮数和保留近期轮数即可。插件沿用 Magpie 已有供应商配置与鉴权，无需额外填写 API Key。

Multi-provider Magpie Responses middleware and settings page for epoch-aligned, cache-friendly, lossless ordered text-history archives (`history-v5`). Retains tool arguments, full results, user corrections, and completion evidence across rollovers while enforcing both model-turn and user-turn budgets. Independent community plugin; not an official Magpie or relay product.

## 安装

在 Magpie 中打开 **Plugins → Discover → Unofficial, on GitHub**，找到仓库 `gungod-99/magpie-session-reset`，点击 **Install / 安装**。本仓库使用官方 `magpie-plugin` GitHub topic；搜索索引和发现页缓存可能延迟显示。

也可一条命令安装：

```sh
magpie plugin add github:gungod-99/magpie-session-reset#main
```

Windows 用户可下载 [main 源码 ZIP](https://github.com/gungod-99/magpie-session-reset/archive/refs/heads/main.zip)，解压后双击 `install.cmd`。离线安装与从旧包名 `xingchi-session-reset` 迁移的方法见[安装配置教程](docs/安装配置教程.md)。

推荐来源明确跟随 `#main`，之后在插件列表点击本插件的 **更新** 即可安装最新提交。原已安装 `xingchi-session-reset` 的用户建议先记下现有规则，安装新包 `magpie-session-reset` 并配置保存后，卸载旧包 `magpie plugin rm xingchi-session-reset`，避免双插件同时处理同一供应商。

## 页面配置

1. 安装并启用插件，打开 Magpie 的 **会话历史保护** 页面。
2. 点击 **添加规则**，在 **供应商** 下拉框选择需要保护的供应商（如 Chat、星驰、Omni 或其他自定义 Responses 中转站）。
3. 保持默认 **触发轮数 80**、**保留近期轮数 24**，按需调整 **移除历史推理块** 和 **启用此规则**。
4. 点击 **添加到规则**，再点击页面底部 **保存更改**。新规则对后续请求立即生效。
5. 使用 **编辑 / 删除 / 启用** 管理各供应商；没有规则的供应商不处理，空规则列表表示全部不处理。

![Magpie 中的供应商规则配置页面](docs/settings-page.jpg)

| 页面选项 | 默认值 | 作用 |
| --- | --- | --- |
| 触发轮数 | 80 | 同时约束模型输出项数与用户轮次，达到该阈值时按分段 Epoch 滚动，整数 2–95 |
| 保留近期轮数 | 24 | 每次分段滚动后至少保留的近期原生轮数，正整数且小于触发轮数 |
| 移除历史推理块 | 开启 | 多 Key 轮询中转站建议开启以防跨账号推理密文报错；关闭后仍会清理绑定密文并保守计入模型项预算 |
| 启用此规则 | 开启 | 关闭后暂不处理该供应商 |
| 启用诊断日志 | 关闭 | 全局排障统计（含 `epoch`、`modelTurns`、`userTurns` 等），不记录对话正文、凭据或工具参数 |

## 核心机制与 0.5.0 优化

- **分段 Epoch 稳定归档（大幅提升长会话提示词缓存命中）**：旧版在超过 80 轮后每新增 1 轮都会改写归档前缀，导致 80 轮以后每轮缓存 100% 失效。`0.5.0` 采用无状态确定性分段（默认 80/24 下步长 `step = 55`）：
  - **Epoch 0（1–79 轮）**：历史原样发送，保留原始 `prompt_cache_key`。
  - **Epoch 1（80–134 轮，连续 55 轮）**：归档前缀字节级完全不变，原生近期历史从 24 轮自然增长至 78 轮（+1 条归档 = 79 < 80），`prompt_cache_key` 确定性切换为 `...-e1`，在安全重置会话键的同时保持连续 55 轮高缓存命中。
  - **Epoch 2（135–189 轮）**：前进至下一个分段，原生轮次回到 24 轮，归档前缀与 `...-e2` 再次稳定 55 轮，以此无限续接。
- **双维度轮次保护（模型输出项 + 用户轮次）**：同时统计模型输出项（助手回复、工具调用、`mcp_approval_request` 及关闭 `dropReasoning` 时保留的推理摘要）与用户消息轮次，任意一侧达到阈值即触发安全滚动，避免只计数模型侧或只计数用户侧导致的漏拦截。
- **完整工具与 MCP 审批边界**：保持 `function_call` / `custom_tool_call` / `shell_call` / `apply_patch_call` 等并行配对以及 `mcp_approval_request` / `mcp_approval_response` 完整配对不被切分；推理摘要与其紧邻模型输出保持在同一侧。
- **严格指令顺序与零重复执行**：续接策略自动插入在开头的 `system` 指令之后，不出现 `developer` 排在 `system` 前面的非法顺序；同一请求周期内 `onRequest` 与 `onProvider` 通过 `ctx.state` 去重，避免重复序列化超大历史（故障切换到不同规则供应商时仍正常重跑），并支持 `magpie/<provider>/<model>` 路由前缀。
- **与客户端压缩互补，实现不断线长会话**：本插件在上下文 token 未达窗口上限前，通过无损归档突破中转站 100 轮限制；当 token 最终接近窗口上限时，`/responses/compact` 原样放行，原生 `compaction` 锚点原样保留，二者协同工作，无需中断对话或执行 `/new`。
- **完整兼容历史格式**：向后兼容旧版 `xingchi-session-reset/history-v4`、`history-v1` 及 `continuation-v1` / `history-v2` / `history-v3` 归档与旧版 `providers`/`all` 配置迁移。

## 适用范围

处理进入 Magpie 中间件链的 Responses 请求，需要支持静态插件页面及配置桥接的较新 Magpie。页面仅请求官方 `providers:list` 权限以读取供应商名称和 ID，不读取供应商密钥，不启动额外服务。

WebSocket 直连、多模态上游续接和跨账号加密压缩密文未做全量实测。媒体、原生指令锚点或未完成工具过多导致无法安全切分时，会明确报错而不会静默丢弃历史。

## 更新、停用与卸载

```sh
magpie plugin update
magpie plugin off magpie-session-reset
magpie plugin on magpie-session-reset
magpie plugin rm magpie-session-reset
```

只更新本插件时，在 Magpie 插件列表点击本插件的 **更新**；推荐的 `#main` 来源会跟随分支最新提交。

## 开发与验证

安装 [Bun](https://bun.sh) 后运行：

```sh
bun run test
bun pm pack --destination ./dist
```

真实客户端与多中转站验收结果见[验证报告](docs/验证报告.md)。

## 参考与许可证

- [Magpie 官方插件文档](https://usemagpie.ai/docs/plugins)
- [安装与配置教程](docs/安装配置教程.md)
- [验证报告](docs/验证报告.md)
- [变更记录](CHANGELOG.md) · [MIT](LICENSE)
