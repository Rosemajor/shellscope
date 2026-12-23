# ShellScope

本地优先的开源 SSH 主机管理与运维桌面工具：一个窗口里完成主机管理、终端、SFTP、远程监控、数据库查询、命令编排、笔记与 AI 辅助。

基于 Electron + 原生 ES Modules 构建，无前端打包步骤，数据全部保存在本机。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-0078D6?logo=windows&logoColor=white)](#)

![主机管理](docs/screenshots/hosts.png)

## 功能特性

- **主机管理**：SSH / Telnet / RDP / VNC / 串口多协议主机，分组与标签、凭证管理、隐私模式、全局搜索（`Ctrl+K`）。
- **终端**：xterm 6 终端，多页签、分屏布局、内容搜索、快捷键与命令补全建议、快捷指令、会话录制回放、ZMODEM 文件收发。
- **SFTP**：双栏文件浏览、上传下载（带进度与取消）、新建目录、重命名、权限修改、删除、压缩包解压。
- **远程监控**：Linux（`/proc` + `nvidia-smi`）与 Windows（PowerShell / CIM）双平台采集；综合 / CPU / GPU / 内存 / 磁盘 / 网络六页签，展示运行时间、负载、分区、网卡、GPU 利用率、温度、功耗、风扇转速、显存、GPU 进程，并支持远程进程列表与结束进程。
- **数据库管理**：MySQL / PostgreSQL / SQLite 连接管理、SQL 编辑器与结果表格、查询取消。
- **指令集**：命令模板变量（`{{变量名}}`）、分组管理、对选中主机批量执行。
- **笔记**：Markdown 笔记与安全预览（不执行 HTML / 脚本）。
- **AI 助手**：自带 OpenAI 兼容接口配置（模型名 / Base URL / API Key / 温度），支持多会话、流式输出与随时中止、「注入当前主机上下文」；支持 OpenAI tools 函数调用循环（最多 6 轮），可调用内置工具（列出主机 / 执行 SSH 命令 / 检索笔记）以及已启用的 MCP 工具，对话中展示每次工具调用的参数、结果与耗时；密钥只保存在本地。
- **MCP**：内置 MCP（Model Context Protocol `2025-03-26`）客户端与服务端。客户端支持 stdio 与 Streamable HTTP 两种传输，可添加 / 启停 / 编辑 / 删除 / 测试服务器并自动把工具接入 AI 助手；服务端可选开放 `http://127.0.0.1:<端口>/mcp`，使用 Bearer Token 鉴权，向外部 MCP 客户端暴露只读的主机 / 笔记 / 指令工具，SSH 命令执行默认关闭、需显式开启，且永不返回密码或私钥。
- **本地数据**：JSON 导出导入、密码加密的本地同步文件（AES-GCM），敏感字段使用系统安全存储（Electron `safeStorage`）加密落盘。
- **体验**：深色 / 浅色 / 跟随系统主题、可折叠侧栏、系统托盘驻留（关闭窗口不退出，托盘右键退出）、单实例运行。

## 界面截图

以下截图均在隔离的临时数据目录中、连接本地 fixture 拍摄，主机、凭证、数据库与对话内容全部为演示数据。

| 终端与快捷指令 | 远程监控（GPU） |
| --- | --- |
| ![终端](docs/screenshots/terminal.png) | ![远程监控](docs/screenshots/monitor-gpu.png) |

| SFTP 文件管理 | VNC 远程桌面 |
| --- | --- |
| ![SFTP](docs/screenshots/sftp.png) | ![VNC](docs/screenshots/vnc.png) |

| 指令集 | 笔记与 Markdown 预览 |
| --- | --- |
| ![指令集](docs/screenshots/commands.png) | ![笔记](docs/screenshots/notes.png) |

| SQL 查询 | 设置 |
| --- | --- |
| ![SQL](docs/screenshots/sql.png) | ![设置](docs/screenshots/settings.png) |

| AI 助手与 MCP 工具调用 | MCP 服务器与工具 |
| --- | --- |
| ![AI 助手与 MCP 工具调用](docs/screenshots/ai-mcp.png) | ![MCP 设置](docs/screenshots/mcp-settings.png) |

## 快速开始

要求：Windows 10/11 x64，Node.js 20+。

```bash
npm install
npm start        # 启动应用
npm run dev      # 启动并输出 Electron 日志
npm test         # 后端测试 + 界面端到端测试
npm run dist     # 打包 NSIS 安装包到 release/
npm run pack     # 仅生成免安装目录 release/win-unpacked/
```

也可以双击 `start.bat`：优先启动已打包的 `release/win-unpacked/ShellScope.exe`，否则使用本地 Electron 运行时。

## 测试

```bash
npm test
```

- `scripts/test-backend.mjs`：18 项后端检查（存储加密、路径守卫、压缩包穿越防护、SSH/SFTP/ZMODEM 往返、监控解析、加密同步、SQLite、AI 流式与工具调用、MCP 客户端 / 服务端等）。
- `scripts/test.mjs`：19 项界面端到端检查（通过 Playwright 驱动真实 Electron 窗口，连接本地 SSH / VNC fixture，并使用本地模拟 AI 接口与 MCP fixture）。

测试只使用临时用户目录与本地 fixture，不会读取或修改你正在使用的应用数据。

可用环境变量（测试脚本）：

| 变量 | 作用 |
| --- | --- |
| `SHELLSCOPE_TEST=1` | 启用测试钩子（`testQuit`、`testSetDialogs`） |
| `SHELLSCOPE_USER_DATA=<绝对路径>` | 指定隔离的用户数据目录 |
| `SHELLSCOPE_TEST_EXECUTABLE=<exe 路径>` | 对已打包程序运行界面回归 |
| `SHELLSCOPE_TEST_VIEWPORT=1440x900` | 指定测试窗口尺寸 |

## 目录结构

```
assets/          应用图标（ico / png / svg）
electron/        主进程：main / preload / store / sessions / monitor / sql / sync / archives / vnc / ai / mcp
src/             渲染层：index.html、styles.css、app.js、terminal.js、views/*（原生 ES Modules）
scripts/         测试与本地 fixture（fixture-ssh、fixture-vnc、fixture-mcp-stdio、test-backend、test、make-icon）
docs/            文档与界面截图
```

## 安全与隐私

- 所有数据保存在 Electron 用户数据目录（`state.json`），凭证与私钥经系统安全存储加密后写入，不以明文落盘。
- 渲染层启用 `contextIsolation` + `sandbox`，禁用 Node 集成；IPC 仅接受来自本地页面主框架的调用，并由 CSP 限制脚本、网络与导航。
- 渲染进程发起的 HTTP(S) 请求被拦截，仅允许本地 `ws://127.0.0.1` / `ws://localhost` 连接；AI 请求、SSH、SQL、监控等网络访问均由主进程后端完成。
- 本地文件读写需要用户通过文件对话框授权（PathGuard），压缩包解压防目录穿越。
- 应用无遥测、无云账号、无自动上传；默认示例主机全部使用文档网段 `192.0.2.0/24`，不包含任何真实地址或凭据。
- AI 请求只会发送到你自己配置的 Base URL，API Key 仅保存在本机（经 `safeStorage` 加密，界面与导出均不回显明文）。
- 外部 MCP 服务端只监听 `127.0.0.1`，所有请求需携带 Bearer Token（常量时间比较）；工具返回内容不会包含主机密码、私钥或口令；SSH 执行工具默认关闭，开启后等同于允许调用方以已保存凭证在主机上执行命令，请自行评估风险。
- MCP 客户端会按你的配置启动本地 stdio 命令或连接远程 HTTP 服务，请只添加可信的 MCP 服务器。

发现安全问题请通过 GitHub Issues 或仓库 Security 页面反馈。

## 贡献

欢迎提交 Issue 与 Pull Request。提交前请先运行 `npm test` 并确保全部通过；代码风格保持与现有文件一致（原生 ES Modules、无新增构建链）。

## 免责声明

ShellScope 是独立开发的开源项目，与任何第三方商业软件无关，也不包含任何官方授权、云同步、激活或更新服务。使用本工具连接远程主机、数据库或 AI 服务时，请遵守相关法律法规与目标系统的使用条款，风险自负。

## 许可证

[MIT](LICENSE) © 2026 Rosemajor
