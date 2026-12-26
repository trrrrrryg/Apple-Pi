<div align="center">
  <img src="app/renderer/assets/app-icon-rounded.png" width="84" alt="苹果Pi 图标">
  <h1>苹果Pi · Apple Pi</h1>
  <p><strong>一个能读懂项目、执行任务、展示改动的 Windows AI 编程助手</strong></p>
  <p>从一份可审阅的计划开始，在同一个窗口里看代码差异、跑测试、预览结果。</p>
  <p>
    <a href="https://github.com/trrrrrryg/Apple-Pi/releases/latest"><img alt="最新正式版" src="https://img.shields.io/badge/Release-v1.3.3-2563eb?style=flat-square"></a>
    <img alt="Windows 10 / 11 x64" src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0f766e?style=flat-square">
    <a href="https://github.com/earendil-works/pi"><img alt="基于 Pi Agent" src="https://img.shields.io/badge/Built%20with-Pi%20Agent-4338ca?style=flat-square"></a>
  </p>
  <p>
    <a href="https://github.com/trrrrrryg/Apple-Pi/releases/download/v1.3.3/ApplePi-Full-1.3.3-win-x64.exe"><strong>下载 Windows 正式版 1.3.3</strong></a>
    &nbsp; · &nbsp; <a href="https://github.com/trrrrrryg/Apple-Pi/releases/latest">最新发布</a>
    &nbsp; · &nbsp; <a href="https://github.com/trrrrrryg/Apple-Pi/issues">反馈问题</a>
  </p>
</div>

![苹果Pi 工作流演示，展示从提出任务到审阅计划和选择执行权限的过程](docs/github-assets/apple-pi-workflow.gif)

<div align="center">
  <a href="#快速开始">快速开始</a> · <a href="#工作台">工作台</a> · <a href="#远程连接">远程连接</a> · <a href="#模型与扩展">模型与扩展</a> · <a href="#常见问题">常见问题</a> · <a href="#从源码运行">从源码运行</a>
  <br>
  <sub><a href="docs/github-assets/apple-pi-workflow.mp4">查看带音轨的 MP4 演示</a> · 演示使用示例项目，部分界面随版本更新有所调整。</sub>
</div>

## 快速开始

1. **安装应用。** 在 [最新发布页](https://github.com/trrrrrryg/Apple-Pi/releases/latest) 的 **Assets** 中选择以 `ApplePi-Full-` 开头的 `.exe`。完整安装包自带运行组件和 Git、ripgrep、fd，无需另装 Node.js。项目需要的 Python 等环境按需安装。
2. **连接模型。** 打开「设置 → 模型」，选择厂商并登录或填写 API Key，也可以连接本地模型。回到输入框，确认当前模型。
3. **选择项目。** 点击「新建任务」，选择项目文件夹。讨论想法、整理资料时，可以直接使用非项目对话。
4. **先看一遍计划。** 初次接触仓库时，建议选择「只读」。确定修改范围后，再切换到「每次确认」。

试试把下面这段话发给苹果Pi：

> 请先只读检查这个项目，找出启动入口和测试命令。列出一个最值得优先修复的问题，给出文件位置、判断依据和验证步骤，等我确认后再修改。

### 安装与更新

| 你的情况 | 操作 |
| --- | --- |
| 第一次安装 | [下载 1.3.3 完整安装包](https://github.com/trrrrrryg/Apple-Pi/releases/download/v1.3.3/ApplePi-Full-1.3.3-win-x64.exe) · Windows 10 / 11 x64 · 约 251.5 MiB |
| 已安装支持在线更新的正式版 | 启动后查看设置旁的「新版本」，或进入「设置 → 版本更新 → 检查更新」 |
| 正在运行任务 | 下载后可选择退出时更新；若点击「重启安装」且仍有运行中的任务或命令，会弹出确认框，确认后自动停止任务并重启安装 |
| 查看历史版本 | [全部发布记录](https://github.com/trrrrrryg/Apple-Pi/releases) · [1.3.3 更新说明](https://github.com/trrrrrryg/Apple-Pi/releases/tag/v1.3.3) |

<details>
<summary>如何核对 1.3.3 安装包？</summary>

应用内更新会检查配套的 [签名文件](https://github.com/trrrrrryg/Apple-Pi/releases/download/v1.3.3/ApplePi-Full-1.3.3-win-x64.exe.sig)。手动安装只需下载 EXE。要核对文件完整性，请在下载目录打开 PowerShell。

```powershell
Get-FileHash -Algorithm SHA256 .\ApplePi-Full-1.3.3-win-x64.exe
```

该版本的 SHA-256 为 `ce1f95446372bce5faf2aa73ab56e5820838ae83db2897d9ce0c5611b7b8b7e7`。

</details>

## 工作台

![苹果Pi 主界面，左侧按项目组织任务，中间显示对话、计划和工具调用](docs/github-assets/apple-pi-main.png)

| 想完成的事 | 在哪里操作 |
| --- | --- |
| 接着上次的任务继续 | 从左侧项目或非项目对话打开历史记录。长对话可以向前加载更早的消息 |
| 让模型记住项目约定 | 右键项目打开「项目记忆」，填写构建命令、目录约定或测试要求，按需启用随请求附带 |
| 阅读与复制回答 | 长段落按句末标点分组，表格可横向滚动。跨操作按钮选取时保留正文链接与代码，跳过按钮标签 |
| 调整模型等待时间 | 「设置 → 通用 → 模型响应超时」可设置首次响应和流式静默时间，默认分别为 180 秒和 300 秒 |
| 查看已发送的图片 | 左键预览，右键打开、复制或下载。历史会话需保留图片数据 |
| 在执行中补充要求 | 输入框上方的待发送队列支持编辑、排序和暂停。纯文字点「立即发送」后立即显示气泡，当前步骤结束后，Agent 在气泡下方继续回复，附件和工具标签继续排队 |
| 检查文件修改 | 在 Git 项目中打开「改动审查」，查看差异、任务时间线和快照。回退前先确认范围 |
| 验证页面和命令 | 在「成果预览」和「浏览器」查看结果（支持后台无抢焦 CDP 操控与一键转至外部默认浏览器），在「终端」用 PowerShell 或命令提示符运行本地命令；对话区支持智能贴底跟随与「回到底部」悬浮按钮 |
| 调整工作区 | 拖动左侧栏边缘调整宽度。在「设置 → 外观」调整壁纸、圆角、玻璃、亚克力和模糊效果 |

### 规划与执行权限

**计划策略**决定何时列计划，可选「仅明确规划」「智能规划」「总是规划」。**执行模式**决定工具操作是否需要确认。两项可以独立设置。

| 模式 | 适合的任务 |
| --- | --- |
| 只读 | 熟悉陌生仓库、定位错误、审阅现有改动 |
| 每次确认 | 逐项确认有风险的操作，适合日常开发 |
| 自动执行 | 在已核对目录、权限和备份的环境中运行边界清楚的任务 |

<details>
<summary>查看计划策略菜单</summary>

![工作台中的计划策略选项](docs/github-assets/apple-pi-workbench.png)

</details>

## 远程连接

**设置 → 远程连接**顶部提供「**远程连接**」与「**已保存服务器**」两个目录标签。首次连接时，请通过服务器控制台或管理员核对主机指纹后再信任。

| 认证方式 | 使用方法 |
| --- | --- |
| SSH 密码登录 | 填写服务器地址、端口、用户名和密码连接。连接成功后通过系统 `safeStorage` 加密保存到「已保存服务器」，下次可直接一键重连 |
| 密钥直接登录 | 无需填写用户名和密码，界面显示本机 Ed25519 公钥（支持一键复制公钥或复制部署命令）。将公钥添加到目标服务器的 `~/.ssh/authorized_keys` 后点击「验证并连接」，通过后自动探测并保存对应账号 |

在「**已保存服务器**」中可查看每台服务器的实时连接状态（`已连接` / `未连接`）、认证方式和地址，并快捷执行「连接」「查看终端」「断开」或「删除」。对话中的 AI 模型会自动感知已保存服务器列表，在你需要查询、调试或部署时可直接自动调用 `ssh_connect`（或由 `ssh_exec` / `ssh_read_file` / `ssh_write_file` / `ssh_transfer` 按需自动连接，无需手动去设置页点击连接），支持 `ssh_disconnect` 断开，并严格遵循当前任务的权限模式（只读 / 每次确认 / 自动执行）与禁止命令约束。私钥与已保存密码均加密保存在本机，切换设置页或关闭设置会自动清空输入框中未提交的密码，已建立的 SSH 连接会保留。

远程命令逐条独立执行。先用 `whoami` 和 `pwd` 核对身份与目录。需要在某个目录执行命令时，请写在同一行，例如 `cd ~/project && git status`。当前不支持需要持续交互的 Shell 程序。

## 模型与扩展

| 功能 | 如何使用 |
| --- | --- |
| 云端模型 | 在「设置 → 模型」管理内置厂商和 OpenAI 兼容服务，选择可见模型，按模型能力配置推理强度与图片输入 |
| 账号登录 | 支持 ChatGPT 和 Grok（xAI）等登录入口。可用模型及额度由对应服务决定，Grok Build 的第三方模型目录不会自动同步 |
| 本地模型 | 检测 Ollama、LM Studio、llama.cpp 等本地运行环境，确认服务已启动并加载模型 |
| 联网搜索 | 启用本地 SearXNG 后优先走本地服务，服务不可用时搜索词可能转交 Tavily。遇到 HTTP 429 会暂停重复请求 |
| MCP 与 Skill | 在「设置 → 扩展与联网」管理工具和技能，在输入框中选择当前任务需要的能力 |
| 输出与用量 | 查看 Markdown、代码块、表格和 Mermaid 图表，在「Token 用量」中检查消耗 |

> [!IMPORTANT]
> 开启项目记忆后，相关内容会随请求发送给所选模型。联网搜索和第三方工具也可能向外部服务发送数据。请勿在记忆、提示词、日志或公开截图中放入密码、私钥和访问令牌。执行模式控制应用内操作，不能隔离系统权限。

## 常见问题

<details>
<summary>为什么下载页上还会看到 1.4.2 或预览版 2.x？</summary>

仓库保留了早期发布记录，预览版也使用单独的版本号。安装正式版请以 [Latest](https://github.com/trrrrrryg/Apple-Pi/releases/latest) 指向的完整安装包为准。GitHub 自动生成的 Source code 压缩包用于查看源码。

</details>

<details>
<summary>为什么找不到 SSH，或连接时提示指纹变化？</summary>

先确认已安装 1.1.5 或更高版本，并打开「设置 → 远程连接」。工作台的终端菜单用于本机命令。指纹变化时应用会阻止连接，请先向管理员核实服务器是否重装或更换了主机密钥。

</details>

<details>
<summary>模型列表为空或搜索返回 429 怎么办？</summary>

先检查厂商是否完成授权、模型是否已启用、本地服务是否运行。搜索返回 429 表示服务正在限流，请等待冷却结束，再检查 SearXNG 状态或 Tavily 额度。

</details>

<details>
<summary>任务为什么排队？</summary>

达到并发上限或同一目录已有写入任务时，应用可能先让任务排队。查看输入框附近的等待原因。重启后若恢复为草稿，请重新核对文字、附件、工具和权限后再发送。

</details>

## 从源码运行

[下载 1.3.3 源码快照](https://github.com/trrrrrryg/Apple-Pi/releases/download/v1.3.3/ApplePi-1.3.3-source.zip) · 当前 `main` 已包含对话排版、按钮文字选取与 SSH 历史修复、模型超时设置、对话图片预览与下载、空闲 SSH 更新重启修复、更新忙碌重启确认弹窗、智能对话滚动、后台无抢焦原生 CDP 内置浏览器、模型自动连接已保存服务器、SSH/SFTP 调试部署工具、Grok 登录、队列立即发送和搜索回退。开发版使用独立版本号 `2.4.1`，正式版构建时单独指定版本。

在 Windows 上准备 Git、Node.js 22 或更高版本和 npm，然后执行以下命令。

```powershell
git clone https://github.com/trrrrrryg/Apple-Pi.git
Set-Location .\Apple-Pi\app
npm ci
npm start
```

也可使用仓库根目录的 [run.bat](run.bat) 启动开发版。

| 在 `app` 目录运行 | 用途 |
| --- | --- |
| `npm test` | 运行自动化测试 |
| `npm run test:desktop` | 在临时配置中检查 Electron 桌面工作流 |
| `npm run dist:preview` | 在 `app/dist/` 构建本地预览版，不上传 GitHub |

### 代码导航

[主进程与本地服务](app/main/) · [IPC 桥接](app/preload/) · [界面与主题](app/renderer/) · [自动化测试](app/test/) · [构建脚本](app/scripts/)

[技术文档](docs/技术文档.md) · [正式版 GitHub 更新机制](docs/正式版-GitHub更新.md) · [自建更新服务](docs/更新服务器部署说明.md)

## 反馈与致谢

通过 [GitHub Issues](https://github.com/trrrrrryg/Apple-Pi/issues) 反馈问题时，请附上应用版本、Windows 版本、复现步骤、预期效果和实际结果。提交前请遮盖账号、服务器地址、项目路径和其他敏感信息。

苹果Pi 基于开源 [Pi Agent](https://github.com/earendil-works/pi) 和 Electron 构建，由本仓库独立维护。感谢上游项目及社区贡献者。

仓库根目录暂未提供独立许可证文件。二次开发或分发前，请向维护者确认授权范围。第三方组件、字体、模型与服务遵循各自的许可证和使用条款。
