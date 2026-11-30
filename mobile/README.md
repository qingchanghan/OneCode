# 手机远控

手机浏览器经 HTTPS 访问中转，开发机主动建立 WSS 连接。首版配对一部手机与一台开发机，支持在 Codex 和 DeepSeek Harness 的运行实例中查看历史、发消息和引导。同一套网页可在 Safari 和 Android 浏览器中打开。

## 配对和服务

1. 在可信设备上运行 `python3 mobile/pair.py <新的私有目录> --origin https://<中转地址> --name <主机名>`。将 `relay.json` 安装到中转服务的凭据目录，将 `host.json` 安装到开发机的用户私有目录。两端文件权限为 600。
2. 中转使用 Python 3.11 和 aiohttp。使用 `mobile/systemd` 中的 service 与 timer 部署时，代码位于 `/opt/harnessdesk/mobile`，Python 位于 `/opt/harnessdesk/venv/bin/python`。短期 IP 证书由 certbot 续期，续期成功触发服务重启。部署的 systemd 服务监听 TCP 443，通过 CAP_NET_BIND_SERVICE 绑定端口。
3. 在开发机保留仓库目录结构，选择能加载 aiohttp 和 cryptography 的 Python 3.9 或以上版本，将支持 SQLite 和 Zstandard 的 Node.js 加入 PATH。运行 `python mobile/host.py /path/to/private/host.json`。使用用户级进程管理器启动可让它在 SSH 断开后继续工作。若网络需要代理，在主机配置的 `proxy` 字段填写允许此应用流量的 HTTP 代理。
4. 手机打开可信设备生成的 `phone.url` 或扫描对应的私有二维码。链接片段用于本机配对，页面加载时立即从地址栏移除。它包含当前设备的控制凭据，应像密码一样保存。首次页面及代码更新依赖对中转 HTTPS 站点的信任。
5. 中转持有两端访问令牌的摘要。对话请求和响应使用 AES-GCM 加密，请求编号和方向参与认证。开发机验证有效期并在 SQLite 中登记写请求编号。断线后核对原生历史再决定是否重发。轮换配对时用新目录生成凭据，替换两端配置并重启，中转会拒绝旧令牌。

## 验收记录

2026-11-30，在 H20 回环网络上运行独立中转、开发机客户端和网页实际引用的 Web Crypto 通信模块，从两个已打开的原生测试会话读写。共返回 390 条 Codex 和 DeepSeek 会话。Codex 记录包含用户标记 MOBILE-4f6dcbc6 和助手引导回复 GUIDE-4f6dcbc6。DeepSeek 记录包含用户标记 MOBILE-e329896e 和助手引导回复 GUIDE-e329896e。浏览器界面另以隔离的测试数据验证了配对、会话选择和轮中引导。

VPS 的 8443 从 Mac 可完成 TLS 并加载页面。H20 出口代理连接同一 IP 时，443 返回 CONNECT 200，8080、8443、9443 返回 CONNECT 403。8080、9443 测试期间确有 HTTPS 监听，分别从 Mac 验证返回 204。H20 直连三个备用端口均未完成 TLS。VPS 切换为 443 后，H20 经代理使用系统证书校验成功建立 WSS。外部客户端经中转读取 391 条会话，向 Codex 和 DeepSeek 各发送一轮并引导。两条原生记录分别包含回复 GUIDE-84e0176f 和 GUIDE-aebd8e76。H20 用户级 cron 每分钟确保单实例客户端运行。Mac 合盖后的手机真机验收需单独记录。

`tests/mobile_smoke.mjs` 可对专用会话执行真实发送和引导。传入私有测试配置文件（origin、token、secret）及 Codex 和 DeepSeek 的原生会话 ID。测试将修改这两条会话的历史。

## 在自己的 iPhone 上运行

在 Mac 安装 Xcode，打开仓库的 `ios/HarnessDeskPhone.xcodeproj`，选择 `HarnessDeskPhone` scheme。原生 App 支持 iOS 18 及以上。它沿用当前中转的一台主机配对配置。

1. 将 iPhone 连接 Mac，在 Xcode 的运行目标中选择这台手机。在目标的 **Signing & Capabilities → Team** 选择自己的 Personal Team。首次使用请按 Xcode 和 iPhone 的提示配对设备、开启开发者模式。
2. 在 Xcode 按 **⌘R**。打开手机上的 HarnessDesk，粘贴 Mac 的「手机连接 → 复制连接令牌」生成的个人令牌，或用现有配对二维码。凭据存放在这部手机的钥匙串。
3. 在顶部依次点选「机器」「Agent」「项目」，编号表示展开顺序；再点已选项可移除该层，至少保留一层，或搜索会话。打开后会在前台轮询原生记录和状态；支持 Markdown、代码块、折叠工具记录和已公开的思考摘要。历史页可翻到更早的消息。手机回到前台时自动刷新。
4. 空闲时点上箭头发送。原生会话运行中点「引导」补充当前轮要求，DeepSeek 还可在旁边的菜单选择「排到下一轮」。若中途断线，请先核对原生记录再决定是否重发。

2026-11-30 的原生客户端验收使用 Xcode 27.2 构建通用 iPhone Release。另在 Mac 运行同一份 Swift 通信代码，经公网中转从 devbox 读取 392 条会话，确认 Codex 和 DeepSeek Harness 均接收了消息、当前轮引导，且历史中有按引导生成的回复。iPhone 安装、相机扫码与合盖实测待真机验收。

个人令牌与原有二维码授权相同的主机。Mac 把导入的配对信息保存在登录钥匙串，iPhone 首次验证后写入设备钥匙串，重新打开 App 会恢复连接。令牌持有人可以操控会话；轮换配对会同时撤销旧令牌和旧二维码。
