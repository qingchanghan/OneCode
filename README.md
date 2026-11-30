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

- **找会话。** Mac 侧栏按「机器 → Agent → 会话」展开，支持搜索、置顶和最近会话。「分组浏览」可以按选择顺序叠加机器、Agent、项目。新建时指定机器、Agent 和项目目录。
- **看执行过程。** 聊天支持 Markdown、图片、代码和静态 HTML 预览。公开的思考摘要、工具调用与结果默认折叠，有原生 goal 时显示目标和状态。原生端与 OneCode 共用会话记录，更新速度取决于原生落盘和网络。
- **调下一轮。** 支持写入的会话可以从原生目录选模型和思考强度；Codex 还可选该模型支持的速度档位。引导当前轮会沿用该轮设置。
- **审查 Git 变更。** Mac 可在对话右侧查看项目所在机器的工作区、暂存区或分支差异，按文件展开增删行，分支比较可切换基准。
- **查用量。** Mac 输入框下方可分别展开会话统计、Token 用量和上下文占用，查看来源提供的缓存命中率、首 Token 延迟、输出速度及费用。界面区分原生读数、分项估算和缺价调用。Codex、Claude Code、Antigravity 的订阅额度依赖各自可用的额度来源。
- **从手机接手。** iPhone、手机浏览器和 Android 客户端通过 HTTPS 中转访问已配对的机器。手机首页显示最近会话，独立的分组入口支持机器、Agent、项目逐层展开。聊天页支持展开执行过程、查看本页变更和用量明细。每台开发机独立建立出站 WSS 连接；Mac 离线时，持续在线并运行主机进程的 Linux 开发机仍可访问。

各 Agent 的原生接口、已验证的组合和待验收场景见[功能验收记录](docs/requirements-status.md)。

## 快速开始

### 在 Mac 上打开第一条会话

在 macOS 13 或更高版本准备 Swift 5.9+ 工具链和 Python 3。在要读取历史的每台机器上安装 Node.js，建议使用 22.22 或更高的 22.x 版本，并确保能加载内置的 SQLite 和 Zstandard 模块。以下命令从仓库根目录执行。

```sh
node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; import { zstdDecompressSync } from 'node:zlib'"
make app
open .build/OneCode.app
```

左侧「连接 → 本机」会列出当前用户已有的 Agent 会话。要添加远程主机，先确认 SSH 别名能免交互登录，并且非交互 shell 能找到 Node.js。下面以 `devbox` 为例。

```sh
ssh -o BatchMode=yes devbox 'node --version'
```

在侧栏左下角点「连接 SSH 主机」，输入别名。展开机器与 Agent，点会话即可查看记录。按 **⇧⌘N** 可新建会话。首次启动时也可以用 `open .build/OneCode.app --args --ssh devbox` 直接添加机器。

需要发送或引导时，在会话所在机器启动并登录对应的原生服务，并让控制脚本使用的 Python 能导入 `aiohttp`。Mac 客户端使用系统 Python 3；SSH 控制优先查找 `python3.9`，其次是 `python3`。仅浏览历史时，Mac 通过现有 SSH 连接下发读取脚本。

### 在 iPhone 上连接开发机

1. **准备中转和主机。** 已有配对的用户可直接进入下一步。首次自建时，在可信机器生成一组配对文件，目录必须是新目录。将下例中的域名换成你自己的 HTTPS 中转地址。

   ```sh
   python3 mobile/pair.py "$HOME/.onecode-pair" --origin https://relay.example.com --name devbox
   ```

   中转使用 `relay.json` 和 TLS 证书。开发机使用 `host.json` 启动 `mobile/host.py`，所用 Python 需要 `aiohttp` 和 `cryptography`。将进程设为常驻后，SSH 断开时也能接受手机请求。部署、证书和添加第二台主机的步骤见[手机远控指南](mobile/README.md)。
2. **安装 iOS 客户端。** 在 Mac 上运行 `open ios/HarnessDeskPhone.xcodeproj`，选择 `HarnessDeskPhone` scheme 和已连接的 iPhone（iOS 18+）。在 **Signing & Capabilities → Team** 选择自己的开发团队，按 **⌘R** 安装。首次真机调试按系统提示信任 Mac、开启开发者模式。
3. **配对一次。** 在 Mac 的「手机连接 → 导入配对文件」选取生成的 `phone.url`，再点「复制连接令牌」。打开 iPhone 上的 OneCode，粘贴令牌或扫描配对二维码。验证成功后凭据保存在钥匙串，下次打开即可恢复连接。配对文件和令牌仅保存在自己的设备上。

## 开发说明

### Mac 客户端

Mac 使用 SwiftUI、AppKit 和 Swift Package Manager。界面在 [Sources/HarnessDesk](Sources/HarnessDesk/)，历史索引和 Git 差异由 [host.mjs](Sources/HarnessDesk/Resources/host.mjs) 读取，[hdesk.py](Sources/HarnessDesk/Resources/hdesk.py) 选择本机或 SSH，[live.py](Sources/HarnessDesk/Resources/live.py) 连接原生运行时。

```sh
swift run --jobs 2 OneCode           # 本机调试
make app                            # 打包 Release，包含图标、读取脚本和临时签名
```

排查单台主机的索引或连接时，可直接调用同一后端。把示例中的 ID 替换为列表返回的原生会话 ID。

```sh
engine=Sources/HarnessDesk/Resources/hdesk.py
python3 "$engine" --host local --host devbox list
python3 "$engine" --host devbox history Codex THREAD_ID
python3 "$engine" --host devbox status "DeepSeek Harness" SESSION_ID
```

DeepSeek Harness 的自接模型按 provider 和模型维护单价。Mac 的「下一轮设置 → 自接模型单价」可通过已登录的 `maas` CLI 导入服务价格，缓存时长价可手动补全。Claude Code 可用 [claude_meter.py](Sources/HarnessDesk/Resources/claude_meter.py) 采集 statusLine 额度，或读取已有的 OpenUsage 快照。若已有 statusLine 命令，在它前面串接 `python3 /绝对路径/claude_meter.py --pass-through |` 即可沿用原显示。各来源的覆盖情况见[验收记录](docs/requirements-status.md)。

### iOS 客户端

使用带 iOS 18 或更高版本 SDK 的 Xcode。项目保留了原工程名 `HarnessDeskPhone`；构建出的应用名为 **OneCode**。[iOS 源码](ios/HarnessDeskPhone/) 包含配对、钥匙串、中转通信和手机会话界面。工程直接引用 Mac 源码目录中的会话模型、分组和消息渲染组件。显示名称、版本与签名配置在 [Phone.xcconfig](ios/Phone.xcconfig)。

以下命令编译设备目标，适用于检查改动或 CI。真机安装使用上面的 Xcode 签名流程；在模拟器运行时，选择一台已安装对应运行时的 iPhone 模拟器，并用连接令牌配对。

```sh
xcodebuild -project ios/HarnessDeskPhone.xcodeproj -scheme HarnessDeskPhone \
  -configuration Debug -destination 'generic/platform=iOS' \
  -derivedDataPath .build/ios -jobs 2 CODE_SIGNING_ALLOWED=NO build
```

### 测试

以下检查使用临时会话、临时 Git 仓库或模拟服务。Python 测试使用安装了 `aiohttp` 的解释器。

```sh
node --test tests/history.test.mjs
python3 -m unittest discover -s tests -p '*_test.py'
mkdir -p .build/tests
swiftc -j 2 -parse-as-library Sources/HarnessDesk/{ConversationBrowser,ConversationModels,ConnectionToken}.swift \
  tests/library.test.swift -o .build/tests/library
.build/tests/library
```

公网发送、引导和真机测试使用专用测试会话，实际消息会写入原生历史。中转协议、Android 构建和这些测试的入口见[手机远控指南](mobile/README.md)；早期设计取舍见[设计记录](docs/plans/2026-11-30-harnessdesk-design.md)。
