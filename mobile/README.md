# 手机远控与多端部署指南

OneCode 手机端支持 **iOS 原生 App**、**Android 原生 App** 与 **浏览器 PWA** 三种形态，统一共享同一套离线打包的 React/TypeScript 前端，经由自托管 HTTPS 中转服务器与开发机进行 **AES-256-GCM 端到端加密**通信。

## 通信与安全架构

1. **零信任中转（`mobile/relay.py`）**：
   - 中转服务器只保存两端令牌摘要，负责在手机端（HTTPS）与多台开发机（出站 WSS）之间转发加密帧；
   - 支持在 `relay.json` 中同时配置 `phone` 与多设备 `phones` 数组（可分别为 iOS App、Android App、浏览器 PWA 签发独立令牌，互不影响且可单独吊销）；
   - 内置静态 PWA 托管与预压缩 `.gz`（`mobile.js.gz` / `mobile.css.gz`）直接返回，并启用严格安全响应头（CSP / `nosniff` / `no-referrer`）。
2. **开发机上报进程（`mobile/host.py`）**：
   - 每台开发机独立维持出站 WSS 长连接；Mac 合盖离线时，持续在线的 Linux 开发机依然可供手机端正常读写、创建会话与审批提问；
   - 写请求在本地 SQLite 登记防重放序号，断线重连后先核对原生历史再决定是否重发。

## 快速自建中转与配对

1. **生成初始配对凭据**（在可信机器上执行，目标目录必须是新目录）：

   ```sh
   python3 mobile/pair.py "$HOME/.onecode-pair" --origin https://relay.example.com --name devbox
   ```

   - 将 `relay.json` 部署到中转服务凭据目录（权限 `600`）；
   - 将 `host.json` 部署到开发机私有目录（权限 `600`）。

2. **增加第二台开发机**（例如再接入本机 Mac）：

   ```sh
   python3 mobile/pair.py "$HOME/.onecode-pair" --add-host mac --name Mac
   ```

   更新中转的 `relay.json` 并重启中转，再把新生成的 `host-mac.json` 作为该机器的 `host.json` 启动 `mobile/host.py`。原有手机令牌持续有效。

3. **部署中转服务（Linux systemd）**：
   - 参考 `mobile/systemd/` 中的 service 与 timer；
   - 推荐使用 Python 3.11+ 与 `aiohttp`，通过 Let's Encrypt / certbot 维护 TLS 证书并监听 TCP 443；
   - 将 `desktop` 构建出的 `mobile/pwa/*`（含 `.gz`）放入中转的 `mobile/pwa/` 目录即可直接提供全功能 PWA。

4. **在开发机启动主机进程**：
   - 使用安装有 `aiohttp` 与 `cryptography` 的 Python 3.9+，并确保支持 `node:sqlite` 与 Zstandard 的 Node.js 22+ 可用；
   - 运行 `python mobile/host.py /path/to/host.json`（建议配合 systemd user service / launchd / cron 保活）；
   - 若开发机处于代理环境，可在 `host.json` 中配置 `proxy` 字段。

## 手机端安装与配对

- **方式 A — iOS 原生 App（Scheme C，体验最佳）**：
  - 按 [开发者指南](../docs/DEVELOPMENT.md#3-ios-原生客户端scheme-c) 构建 `build:ios-web` 并通过 Xcode / `xcodebuild` 安装到 iPhone（iOS 18+）；
  - 首次打开扫描 Mac 版 OneCode 左下角 **📱 手机图标**中的二维码，或粘贴配对链接，凭据存入系统 Keychain。
- **方式 B — Android 原生 App（Scheme C，永久有效无 7 天限制）**：
  - 按 [开发者指南](../docs/DEVELOPMENT.md#4-android-原生客户端scheme-c) 运行 `sh android/build.sh` 生成 `.build/android/OneCode.apk` 并通过 `adb install -r` 安装（Android 8+）；
  - 打开后粘贴配对链接（支持 `https://.../#token=...&key=...`、`#t=...&k=...` 与 `HD1....` 格式）。
- **方式 C — 浏览器 PWA（免安装）**：
  - 手机直接打开配对链接或扫描 Mac 端配对二维码；页面读取链接片段后立即从地址栏清除并写入本机安全存储，添加到主屏幕即可全屏运行。

## 引擎热更新与同步

开发机上的 `mobile/host.py` 每 15 秒检查一次脚本变化，并在无活跃写请求时自动平滑重启。可通过以下任一方式更新远端引擎：

- **自动同步**：Mac 版 OneCode 启动后自动同步变更的引擎脚本到已连接的手机服务主机；
- **手动同步**：`python3 Sources/HarnessDesk/Resources/hdesk.py --host <ssh-alias> sync-phone-host "$PWD"`。
