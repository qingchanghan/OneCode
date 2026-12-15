# OneCode 开发者指南

本文档面向参与 OneCode 日常开发、打包、真机调试与回归测试的开发者。

## 仓库目录结构

```text
OneCode/
├── desktop/                          # Electron + React/TypeScript 主工程（Mac 桌面端 + 共享移动端前端源码）
│   ├── src/main/                     # Electron 主进程（IPC、SSH 连接池、后台监控 run-watcher、Agent Team 管理）
│   ├── src/preload/                  # 受控 contextBridge 预加载脚本
│   ├── src/renderer/                 # React/TS 前端（桌面端、iOS/Android 离线包与 PWA 共用）
│   │   ├── components/               # 侧栏、对话转录、输入框、权限/速度/余量浮层、Agent Team、MobileNavStack
│   │   ├── stores/                   # Zustand 状态管理
│   │   ├── mobile-bridge.ts          # iOS WKWebView 原生桥接
│   │   └── pwa-bridge.ts             # 浏览器 PWA & Android WebView E2EE 桥接（含 OneCodeNative 适配）
│   ├── src/shared/                   # 主进程与渲染进程共享类型、转录解析、模型/定价逻辑
│   ├── native/                       # macOS 原生 UNUserNotificationCenter 通知插件源码
│   ├── vite.ios.config.ts            # 构建 iOS 离线单包（输出至 ios/HarnessDeskPhone/WebApp/）
│   └── vite.pwa.config.ts            # 构建 PWA & Android 离线单包（输出至 mobile/pwa/）
├── Sources/HarnessDesk/Resources/    # 跨平台共享主机引擎（同步到本机与各 SSH 开发机运行）
│   ├── host.mjs                      # 会话扫描、历史增量缓存、Git Diff、TPS/用量统计（需 Node 22+）
│   ├── live.py                       # Codex / DSH / Antigravity / Claude Code 实时控制与订阅余量采集
│   ├── orch.py                       # 主机常驻 Agent Team 编排守护进程 + 内嵌 onecode-orch CLI
│   ├── hdesk.py                      # 本地/SSH 调度入口与手机主机同步工具
│   ├── claude_meter.py               # Claude Code statusLine 额度采集器
│   └── rthprice.py                   # 自接模型定价查询
├── ios/                              # iOS 原生工程（SwiftUI + WKWebView 离线壳 WebShell.swift）
├── android/                          # Android 原生工程（轻量 build.sh + DeskActivity.java WebView 离线壳）
├── mobile/                           # 端到端加密中继服务（relay.py）、开发机上报进程（host.py）与配对工具（pair.py）
├── tests/                            # Python（unittest + aiohttp HTTP E2E）与 Node.js（node:test）回归测试
└── docs/                             # 设计文档、PRD 与开发指南
```

---

## 日常开发与构建命令

### 1. 类型检查与自动化测试

> 提示：若在含 `GIT_CONFIG_COUNT` 的受管子 shell 中运行 Node/Git 命令，请加 `env -u GIT_CONFIG_COUNT`。

```sh
# TypeScript（主进程 + 渲染进程）严格类型检查
cd desktop && npm run typecheck

# Python 单元测试（含 aiohttp 真实 HTTP /node/spawn E2E、Antigravity 权限矩阵、Node 自动探测）
cd ..
python3 -m unittest discover -s tests -p '*_test.py' -v

# Node.js 历史解析与移动端 UI 测试
node --test tests/history.test.mjs tests/mobile-ui.test.mjs
```

### 2. macOS 桌面端打包、可视化验收与安装

> 若父进程环境导出了 `ELECTRON_RUN_AS_NODE=1`，启动 Electron 或打开 `.app` 时务必加 `env -u ELECTRON_RUN_AS_NODE`。

```sh
# 打包并签名（自动编译 native/onecode_notify.node 并用钥匙串 Apple Development 证书签名）
cd desktop
npm run pack:mac

# 无录屏权限可视化回归截图（--tour 支持深/浅色切换、选会话、打开余量/权限/速度菜单等指令）
rm -rf /tmp/onecode-tour && mkdir -p /tmp/onecode-tour
env -u ELECTRON_RUN_AS_NODE ./dist/mac-arm64/OneCode.app/Contents/MacOS/OneCode \
  --tour /tmp/onecode-tour \
  "size:1440x900;appearance:dark;wait:8;quotas;wait:2;shot:01-dark;appearance:light;wait:1;shot:02-light"

# 安装到 ~/Applications 并清理 dist 副本避免 Spotlight 重复条目
dest="$HOME/Applications/OneCode.app"
pkill -TERM -f "$dest/Contents/MacOS/OneCode" || true
sleep 1
rm -rf "${dest:?}"
ditto dist/mac-arm64/OneCode.app "$dest"
rm -rf dist/mac-arm64/OneCode.app
env -u ELECTRON_RUN_AS_NODE open -a "$dest"
```

### 3. iOS 原生客户端（Scheme C）

iOS 工程使用 `ios/HarnessDeskPhone/WebShell.swift` 离线加载 `ios/HarnessDeskPhone/WebApp/`（通过自定义 `onecode://` Scheme Handler 提供静态资源）。

```sh
# 1. 构建最新离线 React/TS 产物到 ios/HarnessDeskPhone/WebApp/
cd desktop && npm run build:ios-web && cd ..

# 2. 编译 Release 真机包（替换 YOUR_TEAM_ID 为自己的 Apple Developer Team ID）
xcodebuild -project ios/HarnessDeskPhone.xcodeproj \
  -scheme HarnessDeskPhone \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -derivedDataPath .build/ios-device \
  -jobs 4 \
  DEVELOPMENT_TEAM=YOUR_TEAM_ID \
  -allowProvisioningUpdates build

# 3. 无线或 USB 安装到已连接真机（先用 xcrun devicectl list devices 查看 UDID）
xcrun devicectl device install app --device <DEVICE_UDID> \
  .build/ios-device/Build/Products/Release-iphoneos/OneCode.app
```

> 免费个人签名描述文件有效期为 7 天；加入 Apple Developer Program（$99/年）后可延长至 1 年，或通过 TestFlight 内部测试远程免审分发。

### 4. Android 原生客户端（Scheme C）

Android 端采用零 Gradle 轻量构建脚本 [android/build.sh](../android/build.sh)，自动探测 Homebrew OpenJDK 17/21 与 Android SDK Platform 34 / Build Tools 34.0.0，离线内置 `mobile/pwa/` 全部 React/TS 资源。

```sh
# 1. 构建最新离线前端产物到 mobile/pwa/
cd desktop && npm run build:pwa && cd ..

# 2. 编译、对齐并签名 APK（输出 .build/android/OneCode.apk）
sh android/build.sh

# 3. 安装到已连接真机（小米等设备需在开发者选项中开启「USB 安装」）
adb install -r .build/android/OneCode.apk
```

### 5. 手机网页端（E2EE PWA）部署

```sh
cd desktop && npm run build:pwa && cd ..
# 生成预压缩 .gz 文件供 mobile/relay.py 直接下发
gzip -kf9 mobile/pwa/mobile.js mobile/pwa/mobile.css
# 上传 mobile/pwa/* 到自托管中转服务器的静态目录（默认 /opt/harnessdesk/mobile/pwa/）
```

---

## 远端开发机引擎同步与 Agent Team 守护进程

### 同步引擎与手机主机进程

```sh
# 将本仓库最新引擎与 mobile/host.py 增量同步到指定 SSH 开发机
python3 Sources/HarnessDesk/Resources/hdesk.py --host <ssh-alias> sync-phone-host "$PWD"
```

### Agent Team 编排守护进程（`orch.py`）运维要点

1. **多版本 Python 与 Node 22 自动兼容**：
   - 守护进程本身需要安装 `aiohttp` 的 Python ≥ 3.9（部署脚本按 `venv → python3.12 → 3.11 → 3.10 → 3.9` 自动查找）；
   - 生成的 `~/.local/bin/onecode-orch` CLI 脚本自动绑定高版本 shebang，同时语法兼容 Python 3.6+；
   - `orch.py` 内的 `resolve_node_bin()` 会按 `ONECODE_NODE_BIN → PATH → nvm/fnm/asdf/volta → 系统路径` 自动探测支持内置 `node:sqlite` 的 Node 22+，避免误选系统旧版 Node 18。
2. **重启守护进程前先确认团队空闲**：
   - `orch.py` 将所有团队与节点状态持久化在 `~/.onecode/orch/state.json` 或 `~/.local/share/onecode/orch/state.json`；
   - 升级引擎文件后，仅按 `daemon.json` 中的 PID 优雅停止旧进程，再执行一次 `--admin list` 即可拉起新进程并保留全部已有 Agent Team 状态。

---

## 工程约定与提交检查

1. **视觉变更必先验图**：改动桌面端或移动端界面后，先通过 `--tour` 或真机截屏核对深/浅色模式与布局细节，再安装覆盖。
2. **严禁泄漏隐私信息**：提交前确认工作区与文档中不含真实 SSH 别名、私网/公网 IP、个人路径/用户名、邮箱、Apple Team ID、Webhook Key 或配对令牌。
3. **测试覆盖**：涉及 `host.mjs`、`live.py`、`orch.py` 的改动须补齐对应的单元测试或隔离 HTTP 回归测试，确保 `npm run typecheck`、Python `unittest` 与 `node --test` 全部通过。
