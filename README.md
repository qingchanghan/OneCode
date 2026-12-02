<p><img src="mobile/web/onecode-192.png" alt="OneCode 应用图标" width="80" height="80"></p>

# OneCode

OneCode 是一个跨机器的编码 Agent 会话客户端。在 Mac 上通过 SSH 打开开发机上的原生会话，查看对话和 Git 变更；在 iPhone 上通过自己的中转服务继续同一轮工作。支持 Codex、DeepSeek Harness、Claude Code 和 Antigravity 的历史记录。

## 功能

| Agent | 查看历史 | 新建会话 | 向已有会话发送消息、图片或引导当前轮 |
| --- | --- | --- | --- |
| Codex | 本机、SSH | 在所选项目创建 | 支持已接入原生 app-server 的远程会话。本机 Codex Desktop 的已有会话只读 |
| DeepSeek Harness | 本机、SSH | 在所选项目创建 | 支持运行中的原生 Web Host。执行中可选「引导当前轮」或「排到下一轮」 |
| Claude Code | 本机、SSH | 已登录的原生 CLI 可创建并处理首条消息 | 已有会话只读 |
| Antigravity | 本机、SSH | 已接入 `agy` 首轮创建；登录后的端到端验收待完成 | 已有会话只读 |

- **找会话。** Mac 侧栏有「最近 / 项目 / 分组」三种浏览方式，可按机器或 Agent 筛选、搜索、置顶；悬停时预读会话，切换几乎没有等待。正在回复的会话显示进度，回复结束后发系统通知。新会话在主区域选择 Agent、机器、最近项目，并可直接写首条消息。
- **看执行过程。** 聊天完整支持 Markdown（嵌套与任务列表、表格、引用、代码块）、图片和静态 HTML 预览。每段执行过程折叠为一行摘要（如「运行 3 条命令 · 读取 2 个文件」），展开后逐条查看命令、参数与输出，回复、代码、命令和输出都能一键复制。原生端与 OneCode 共用会话记录，更新速度取决于原生落盘和网络。
- **调下一轮。** 支持写入的会话可以从原生目录选模型和思考强度；Codex 还可选该模型支持的速度档位。引导当前轮会沿用该轮设置。
- **审查 Git 变更。** Mac 可在对话右侧查看项目所在机器的工作区、暂存区或分支差异，按文件展开增删行，分支比较可切换基准。
- **查用量。** Mac 输入框下方可分别展开会话统计、Token 用量和上下文占用，右侧「会话详情」（⌥⌘I）汇总模型、上下文、用量、订阅额度与目标。可查看来源提供的缓存命中率、首 Token 延迟、输出速度及费用；Codex 记录没有首 Token 时间，输出速度按整次请求估算并标注「≈」。界面区分原生读数、分项估算和缺价调用。Codex、Claude Code、Antigravity 的订阅额度依赖各自可用的额度来源。
- **从手机接手。** iPhone、手机浏览器和 Android 客户端通过 HTTPS 中转访问已配对的机器。手机首页显示最近会话，独立的分组入口支持机器、Agent、项目逐层展开。聊天页支持展开执行过程、查看本页变更和用量明细。每台开发机独立建立出站 WSS 连接；Mac 离线时，持续在线并运行主机进程的 Linux 开发机仍可访问。

各 Agent 的原生接口、已验证的组合和待验收场景见[功能验收记录](docs/requirements-status.md)。


### Claude Code 与 Antigravity 续聊

已有的 Claude Code、Antigravity 会话可以直接在 Mac、iPhone、网页和 Android 上继续发消息。OneCode 在会话所在的机器上调用官方 CLI（`claude -p --resume`、`agy --conversation`）后台跑完这一轮，回复写进原生记录后自动出现在界面上。一次一轮：回复进行中不能引导，可以先停止；暂不支持图片和切换模型。CLI 未安装或未登录时，发送会直接给出原因。本机 Codex Desktop 的会话仍只读，避免和桌面端同时写入。

## 快速开始

### 在 Mac 上打开第一条会话

在 macOS 14 或更高版本准备 Swift 5.9+ 工具链和 Python 3。在要读取历史的每台机器上安装 Node.js，建议使用 22.22 或更高的 22.x 版本，并确保能加载内置的 SQLite 和 Zstandard 模块。以下命令从仓库根目录执行。

```sh
node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; import { zstdDecompressSync } from 'node:zlib'"
make app
open .build/OneCode.app
```

左侧「连接 → 本机」会列出当前用户已有的 Agent 会话。要添加远程主机，先确认 SSH 别名能免交互登录，并且非交互 shell 能找到 Node.js。下面以 `devbox` 为例。

```sh
ssh -o BatchMode=yes devbox 'node --version'
```

点侧栏左下角的机器状态，选「连接 SSH 开发机…」并输入别名（也可在「设置 ⌘, → 机器」管理）。点会话即可查看记录，**⌘K** 跳转到任意会话，**⌘N** 新建会话，**⌘F** 在会话中查找，**⇧⌘F** 搜索会话列表，**⌥⌘↑/↓** 在列表中切换，**⌘.** 停止当前轮，**⌘+ / ⌘− / ⌘0** 调整对话字号。在输入框按 **⏎** 发送，**⇧⏎** 换行，可直接粘贴或拖入图片。首次启动时也可以用 `open .build/OneCode.app --args --ssh devbox` 直接添加机器。

需要发送或引导时，在会话所在机器启动并登录对应的原生服务，并让控制脚本使用的 Python 能导入 `aiohttp`。Mac 客户端使用系统 Python 3；SSH 控制优先查找 `python3.9`，其次是 `python3`。仅浏览历史时，Mac 通过现有 SSH 连接下发读取脚本。

### 在 iPhone 上连接开发机

1. **准备中转和主机。** 已有配对的用户可直接进入下一步。首次自建时，在可信机器生成一组配对文件，目录必须是新目录。将下例中的域名换成你自己的 HTTPS 中转地址。

   ```sh
   python3 mobile/pair.py "$HOME/.onecode-pair" --origin https://relay.example.com --name devbox
   ```

   中转使用 `relay.json` 和 TLS 证书。开发机使用 `host.json` 启动 `mobile/host.py`，所用 Python 需要 `aiohttp` 和 `cryptography`。将进程设为常驻后，SSH 断开时也能接受手机请求。部署、证书和添加第二台主机的步骤见[手机远控指南](mobile/README.md)。
2. **安装 iOS 客户端。** 在 Mac 上运行 `open ios/HarnessDeskPhone.xcodeproj`，选择 `HarnessDeskPhone` scheme 和已连接的 iPhone（iOS 18+）。在 **Signing & Capabilities → Team** 选择自己的开发团队，按 **⌘R** 安装。首次真机调试按系统提示信任 Mac、开启开发者模式。
3. **配对一次。** 在 Mac 的「手机连接 → 导入配对文件」选取生成的 `phone.url`，窗口会显示配对二维码；也可点「复制连接令牌」。打开 iPhone 上的 OneCode，扫描二维码或粘贴令牌。验证成功后凭据保存在钥匙串，下次打开即可恢复连接。配对文件和令牌仅保存在自己的设备上。

## 开发说明

### Mac 客户端

Mac 使用 SwiftUI、AppKit 和 Swift Package Manager。界面在 [Sources/HarnessDesk](Sources/HarnessDesk/)，历史索引和 Git 差异由 [host.mjs](Sources/HarnessDesk/Resources/host.mjs) 读取，[hdesk.py](Sources/HarnessDesk/Resources/hdesk.py) 选择本机或 SSH，[live.py](Sources/HarnessDesk/Resources/live.py) 连接原生运行时。

```sh
swift run --jobs 2 OneCode           # 本机调试
make app                            # 打包 Release；有 Apple Development 证书时用它签名，钥匙串授权在重新构建后仍有效
```

排查单台主机的索引或连接时，可直接调用同一后端。把示例中的 ID 替换为列表返回的原生会话 ID。

```sh
engine=Sources/HarnessDesk/Resources/hdesk.py
python3 "$engine" --host local --host devbox list
python3 "$engine" --host devbox history Codex THREAD_ID
python3 "$engine" --host devbox status "DeepSeek Harness" SESSION_ID
```

DeepSeek Harness 的自接模型按 provider 和模型维护单价。Mac 的「下一轮设置 → 自接模型单价」可通过已登录的 `maas` CLI 导入服务价格，缓存时长价可手动补全。Claude Code 可用 [claude_meter.py](Sources/HarnessDesk/Resources/claude_meter.py) 采集 statusLine 额度，或读取已有的 OpenUsage 快照。若已有 statusLine 命令，在它前面串接 `python3 /绝对路径/claude_meter.py --pass-through |` 即可沿用原显示。各来源的覆盖情况见[验收记录](docs/requirements-status.md)。

界面开发不依赖屏幕录制权限：`--tour` 会按脚本操作窗口并把每一步画成 PNG；`make snapshots` 离屏渲染共享的消息、执行过程和模型面板组件。

```sh
.build/OneCode.app/Contents/MacOS/OneCode --tour /tmp/tour \
  "size:1280x800;wait:8;select:关键词;wait:5;shot:conversation;details;wait:2;shot:inspector;new;wait:2;shot:new"
make snapshots                      # 输出到 .build/snapshots
```

### iOS 客户端

使用带 iOS 18 或更高版本 SDK 的 Xcode。项目保留了原工程名 `HarnessDeskPhone`；构建出的应用名为 **OneCode**。[iOS 源码](ios/HarnessDeskPhone/) 包含配对、钥匙串、中转通信和手机会话界面。工程直接引用 Mac 源码目录中的会话模型、分组和消息渲染组件。显示名称、版本与签名配置在 [Phone.xcconfig](ios/Phone.xcconfig)。

以下命令编译设备目标，适用于检查改动或 CI。在模拟器调试时，可用 `SIMCTL_CHILD_ONECODE_PAIRING=<phone.url 内容>` 跳过钥匙串直接配对，`SIMCTL_CHILD_ONECODE_OPEN=<标题关键词>` 打开指定会话，`SIMCTL_CHILD_ONECODE_SCREEN=create|details|settings` 打开对应页面。真机安装使用上面的 Xcode 签名流程；在模拟器运行时，选择一台已安装对应运行时的 iPhone 模拟器，并用连接令牌配对。

```sh
xcodebuild -project ios/HarnessDeskPhone.xcodeproj -scheme HarnessDeskPhone \
  -configuration Debug -destination 'generic/platform=iOS' \
  -derivedDataPath .build/ios -jobs 2 CODE_SIGNING_ALLOWED=NO build
```

### 手机网页与 Android

[mobile/web](mobile/web/) 是手机浏览器和 Android 客户端共用的页面。本地调试时用开发代理在 127.0.0.1 提供当前源码，并把 `/rpc`、`/hosts` 转发到真实中转：

```sh
python3 tools/web_preview.py --pairing path/to/phone.url --port 8788   # 打开它打印的地址
```

### 测试

以下检查使用临时会话、临时 Git 仓库或模拟服务。Python 测试使用安装了 `aiohttp` 的解释器。

```sh
node --test tests/history.test.mjs tests/mobile-ui.test.mjs
python3 -m unittest discover -s tests -p '*_test.py'
mkdir -p .build/tests
swiftc -j 2 -parse-as-library Sources/HarnessDesk/{ConversationBrowser,ConversationModels,ConnectionToken}.swift \
  tests/library.test.swift -o .build/tests/library
.build/tests/library
```

公网发送、引导和真机测试使用专用测试会话，实际消息会写入原生历史。中转协议、Android 构建和这些测试的入口见[手机远控指南](mobile/README.md)；早期设计取舍见[设计记录](docs/plans/2026-11-30-harnessdesk-design.md)。
