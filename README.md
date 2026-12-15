<p><img src="mobile/web/onecode-192.png" alt="OneCode 应用图标" width="80" height="80"></p>

# OneCode

OneCode 是一个跨机器、多端统一的编码 Agent 会话与多智能体协作客户端。在 **macOS 桌面端**通过 SSH 统一管理本机和远端 Linux 开发机上的原生编码会话与 **Agent Team**；在 **iOS、Android 与手机浏览器（PWA）** 上通过端到端加密（AES-256-GCM）的自托管中继随时随地继续同一轮开发工作。

完整支持 **Codex**、**DeepSeek Harness**、**Antigravity** 与 **Claude Code** 四大原生编码 Agent。

## 架构概览

OneCode 采用 **「一套 React/TypeScript 商业级前端 + 一套跨平台主机引擎」** 架构，实现桌面端与三端移动体验 100% 能力拉齐：

| 端 | 技术栈 | 目录 | 特点 |
| --- | --- | --- | --- |
| **macOS 桌面端** | Electron + React / TypeScript + 原生通知模块 | [desktop/](desktop/) | 完整工作台、分屏 Agent Team、Git Diff 与行内批注、原生日夜间主题与 `UNUserNotificationCenter` 通知 |
| **iOS 原生端** | SwiftUI + `WKWebView` 离线壳（Scheme C） | [ios/HarnessDeskPhone/](ios/HarnessDeskPhone/) | 离线内置 React/TS 产物（零白屏冷启）、Keychain 凭据、触感反馈、120Hz 防冲突全屏右滑返回、相册多图上传 |
| **Android 原生端** | 原生 Java `WebView` 离线壳（Scheme C） | [android/](android/) | 离线内置 React/TS 产物、零 Gradle 轻量构建、系统侧滑返回与全屏右滑返回、多图选择器、无 7 天重签限制 |
| **手机网页（PWA）** | 离线打包单页 + WebCrypto E2EE 中继 | [mobile/](mobile/) | 预压缩 gzip、支持多手机独立配对令牌、Safari / Chrome 添加主屏幕即用 |
| **共享主机引擎** | Node.js（22+）+ Python（3.9+） | [Sources/HarnessDesk/Resources/](Sources/HarnessDesk/Resources/) | `host.mjs`（历史索引与增量缓存、Git Diff、TPS 分析）、`live.py`（四 Agent 原生实时控制与余量采集）、`orch.py`（主机常驻 Agent Team 编排守护进程与 `onecode-orch` CLI） |

## Agent 原生支持矩阵

| Agent | 历史与实时控制 | 新建 / 续聊 / 引导 | 模型、速度与权限切换 | 提问交互与订阅余量 |
| --- | --- | --- | --- | --- |
| **Codex** | 原生 `app-server` Unix Socket 全读写 | 支持新建、续聊、轮中引导（Steer）与原生队列 | 实时模型目录、思考强度、`⚡ 标准 / 快速 / 超快` 持久速度档、`🛡` 权限切换 | 异步提问 `request_user_input*` 交互卡片与通知；7 天额度 + 重置券 |
| **DeepSeek Harness** | 原生 Web Host HTTP/RPC 全读写 | 支持新建、续聊、轮中引导与「排到下一轮」 | 实时模型目录、思考强度、`🛡 完全权限 / 工作区内 / 仅可查看 / 自动审查` | `ask_user_question`（兼容 `.jsonl` 与 `.v4.jsonl.zstd`）；精确纯解码 TPS 与 TTFT；原生待办与子代理树 |
| **Antigravity** | 原生 `language_server` Connect-RPC 全读写（离线回退 `agy` CLI） | 支持新建（含空会话延迟首轮权限）、续聊、轮中引导与撤回排队 | 实时模型与思考强度、`🛡 完全访问（Turbo 8 项资源全放行并跨轮继承）/ 工作区内 / 审查模式` | 原生权限 / 命令 / 提问交互卡片（`HandleCascadeUserInteraction`）；纳秒级纯解码 TPS 与 TTFT；`AI Ultra / AI Pro` 分桶余量 |
| **Claude Code** | 原生日志索引 + `claude` CLI 新建与续聊 | 支持新建与带初始任务的续聊（含 Agent Team Worker） | 会话权限与模型参数 | `claude_meter.py` 非阻塞 `statusLine` 额度采集（`Max 20x / 5x`） |

## 核心特性

- **统一会话工作台与检索**：支持「最近 / 分组」视图、按主机/Agent 筛选、跨机全文搜索（⌘K / ⇧⌘F）、置顶与重命名、未读与活跃状态追踪，以及折叠态持久化。
- **高保真对话渲染**：完整 Markdown、Shiki 语法高亮与 Diff、KaTeX 数学公式、Mermaid 真矢量缩放灯箱、静态 HTML 预览、图片粘贴/拖拽/预览，以及助手与用户消息气泡一键复制。
- **输入框实时控制栏**：直接在同一处切换**模型、思考强度、Codex 3 档速度（`⚡`）与会话权限模式（`🛡`）**，无需离开对话或修改命令行参数。
- **Agent Team 多智能体自主编排**：支持 Lead 自主规划模式（Auto Mode）与递归派生（`Lead → Worker → Sub-agent`），由宿主机常驻 `orch.py` 守护进程驱动（Mac 休眠不断链），严格执行轮次 / 深度 / 节点硬上限与一键硬中断暂停；桌面端支持 Lead + Worker 分屏对比查看。
- **全链路提问提醒与状态感知**：任意 Agent 等待人工回答或审批时，侧栏顶部亮起 **`● 待回答 N`** 快捷跳转胶囊、会话行与顶部栏同步切换琥珀色待回答态，并触发 Mac 原生通知横幅、Dock 角标及远端 Webhook（Bark / 企微 / 飞书 / 钉钉等）推送。
- **订阅余量与性能观测**：侧栏底部 **`◔ 余量`** 浮层汇总各平台订阅套餐与重置倒计时；输入框下方实时展示轮次、步数、Output TPS、TTFT、缓存命中率、上下文占用与费用估算。
- **原生级移动端交互**：iOS / Android / PWA 统一采用 GPU 合成视差导航栈，支持 120Hz 左边缘与防冲突全屏右滑返回（自动避让横向滚动代码块、表格、Diff、文字选区、输入框与放大灯箱）并保留列表滚动位置。

## 快速开始

### 环境要求

- **开发机（本机 Mac 或 SSH 远端 Linux）**：
  - **Node.js ≥ 22.5**（推荐 22.22+，需内置 `node:sqlite` 与 `node:zlib` 的 Zstandard 解压支持）；
  - **Python ≥ 3.9** 且安装 `aiohttp`（远程手机主机另需 `cryptography`；`onecode-orch` CLI 脚本兼容系统 Python 3.6+）。
- **Mac 构建机**：macOS 14+、Node.js 22+、Xcode（仅构建 iOS 时需要）、JDK 17 + Android SDK 34（仅构建 Android 时需要）。

### 启动或打包 Mac 桌面端

```sh
# 校验 Node.js 内置模块
node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; import { zstdDecompressSync } from 'node:zlib'"

# 安装依赖并启动开发模式 / 打包签名的 macOS .app
cd desktop
npm install
npm run typecheck
npm run pack:mac          # 产物位于 desktop/dist/mac-arm64/OneCode.app
```

> 详细的多端构建（Mac / iOS / Android / PWA）、可视化回归验收（`--tour`）、远端引擎同步与测试指南请见 **[开发者指南（docs/DEVELOPMENT.md）](docs/DEVELOPMENT.md)**；自托管端到端加密中继与手机配对详见 **[手机远控指南（mobile/README.md）](mobile/README.md)**。

### 常用快捷键（macOS）

| 快捷键 | 功能 |
| --- | --- |
| `⌘N` | 新建会话 |
| `⌘K` | 快速跳转会话 |
| `⌘F` / `⇧⌘F` | 会话内查找 / 搜索会话列表 |
| `⇧⌘G` / `⇧⌘I` | 切换右侧 Git 变更 / 会话详情面板 |
| `⌘.` | 停止当前正在执行的轮次 |
| `⌘,` | 打开设置（机器、通知 Webhook、模型定价、外观） |
| `⏎` / `⇧⏎` | 发送消息 / 换行（支持直接粘贴或拖入图片） |

## 开源与安全说明

- 所有配对密钥、Webhook 地址、SSH 主机配置和会话缓存均仅存于用户本机配置目录，不会提交到版本库；
- 手机远控中继仅负责转发加密密文与主机在线心跳，消息正文与代码片段全程在终端设备间执行 **AES-256-GCM** 端到端加密。
