# 苹果Pi · 正式版 1.3.2 / 预览版 2.4.1

基于 Electron 和 Pi SDK 的 Windows 桌面编程助手。参阅[使用指南](../README.md#快速开始)和[远程连接](../README.md#远程连接)。

## 功能

- 在设置中使用 SSH 密码登录、生成与部署公钥、密钥重连和逐条执行远程命令。
- 支持 Grok 账号登录和 xAI API Key。队列纯文本可立即追加到运行中的任务，气泡即时显示，当前步骤完成后接续执行。
- 本地 SearXNG 不可用时可回退至 Tavily，HTTP 429 会触发冷却。

- 工作区菜单、模型选择器和确认框跟随 Prism 动效档位与速度。窄窗口下输入区菜单可在内部滚动。项目记忆的删除和放弃修改使用主题确认框，按 Esc 可返回编辑。
- 💬 对话式交互 + 流式输出（text_delta 打字机效果）
- 模型选择器支持名称、厂商和完整 ID 搜索，显示自动识别的上下文容量及来源。模型设置按已配置服务优先排列，可搜索服务商或模型，批量获取并选择模型，逐项设置推理、图片输入和显示状态。
- 主聊天和 Bot 支持 Markdown 标题、列表、表格、引用、加粗和行内代码。模型输出的 HTML 作为文字展示。默认点击脚本文件会在文件夹中定位，右键可选择编辑器。
- 💭 thinking/推理过程折叠块展示（thinking_delta）
- 🔧 工具调用卡片（bash/read/edit/write…，running/done/error 状态 + 结果）
- ⛔ 中止 / ▶ 继续 / ＋ 新会话
- 跨项目并发运行，支持排队与取消。重启后排队请求仅恢复为文本草稿，需手动重新发送
- 历史按轮次边界分页，工具展示支持简洁、标准与详细三种模式
- 项目记忆按目录保存在本机，启用后随新请求发送给模型
- Git 改动审查支持回退未暂存文本改动，本次运行最多保留 10 条撤销记录
- 每轮回复下方可展开查看 Token 用量与工具调用明细
- 🔐 密钥只在主进程，渲染进程通过 contextBridge 受控访问

## 运行

在 Windows 的 `app` 目录使用 PowerShell 和 Node.js 22 或更高版本。

```powershell
npm ci
npm start
```

> 需要至少一个 LLM Provider 的凭证（环境变量如 `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / DeepSeek 等，
> 或 `~/.pi/agent/` 下的登录态）。

## 测试

```powershell
npm test                        # 默认测试
$env:APPLE_PI_UI_TEST='1'
npm test                        # 同时运行 Electron 窗口测试
Remove-Item Env:APPLE_PI_UI_TEST
npm run test:desktop            # 使用独立的临时用户配置验证桌面工作流
$env:APPLE_PI_TEST_REPLIES='1'
npm run test:desktop            # 额外验证从临时会话恢复三位专家的示例汇报，无需调用在线模型
Remove-Item Env:APPLE_PI_TEST_REPLIES
$env:APPLE_PI_TEST_MODELS='1'
npm run test:desktop            # 额外用本机临时目录服务验证容量识别、选择与 SDK 一致性
Remove-Item Env:APPLE_PI_TEST_MODELS
```

## 架构

```
渲染进程 (renderer/)  ←─ IPC (contextBridge) ─→  主进程 (main/)
  对话气泡/工具卡片         window.piAgent          AgentService
                                                   └─ createAgentSession (pi SDK)
                                                        ├─ pi-coding-agent (会话/内置工具)
                                                        ├─ pi-agent-core   (Agent 循环/事件流)
                                                        └─ pi-ai           (30+ Provider/密钥)
```

详见 `../docs/技术文档.md` 第 7、8、10 章。

## 本地打包

在 `app` 目录执行 `npm run dist`。Windows x64 安装包生成在 `dist` 目录，构建命令不会上传文件。默认本地构建关闭自动更新。启用更新前需按[更新服务器部署说明](../docs/更新服务器部署说明.md)准备 `APPLE_PI_UPDATE_URL`、`APPLE_PI_PUBLISHER` 与 Windows 代码签名证书。
