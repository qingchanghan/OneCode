# HarnessDesk 0.4 功能验收

2026-11-30。Mac 使用本机或 SSH，iPhone 和 Android 使用同一个公网 HTTPS 中转。下表区分可以操作的功能、实际验收的环境和依赖原生产品的部分。

| 功能 | 已实现与验收 | 当前边界 |
|---|---|---|
| 本机和 SSH 历史 | Mac 与 devbox 的目录都返回 Claude Code、Codex、DeepSeek Harness 和 Antigravity；支持搜索、分页与只剩索引时的提示 | 依赖原生产品保留可读索引和正文；没有验证每一个历史 ID |
| 双端对话与引导 | H20 Codex 通过原生 app-server，DSH 通过 Web Host 发送和引导。此前打开的 Codex Desktop 会话已人工确认双向出现标记；本次验证两个运行时都将当前轮引导落实到最终回复 | Mac 上的 Codex Desktop 共享接口未通过直发及引导实测，Mac 客户端、手机端和 Mac CLI 均屏蔽向其发送。Claude 与 Antigravity 的既有原生会话可阅读，尚未接入当前轮控制 |
| 更新速度 | 新客户端观看会话时等待原生文件或分页库 WAL 发生变化，检测到变化即重新读取；另有约 2.8 秒的超时重读。SSH 和中转传输耗时另计 | 原生产品批量写盘时，记录按批次出现；未承诺逐 token 镜像 |
| 分组与新建 | Mac、iOS 和手机网页提供最近会话及按选取顺序叠加机器、Agent、项目三层分组。新建可选机器、Agent、项目绝对路径。Mac 也可浏览 SSH 目录，手机支持已用路径 | 实际创建取决于对应主机的原生运行时及登录。已验证本机及 H20 的 Codex、DSH 和 H20 Claude 首轮。本机 Claude 当时未登录；H20 Antigravity 首轮需登录，按用户要求推迟；本机缺少独立 agy CLI |
| 模型、思考、速度 | 控件来自原生服务模型目录。H20 Codex 原生读回 gpt-6.2-sol、low、priority；DSH 读回 gemini-4-neon、xhigh。设置随发送应用，DSH 原生模型选择还可能影响其默认设置 | 当前轮引导沿用运行中的设置。不同模型展示的选项由原生服务决定 |
| 聊天与附件 | Mac 和 iOS 支持 Markdown、代码/变更、隔离的静态 HTML 预览、图片、默认折叠的公开过程及工具结果。有原生 goal 时显示目标和状态。两种 H20 Agent 分别识别并回复“红色”，两份原生图片读回均为 168 字节。iOS 可从照片库选择并转换 HEIC | 图片依赖原生记录中可读的字节；部分旧记录只留下附件提示。工具事件和目标的覆盖因产品而异 |
| 手机远控、持久配对 | VPS 上的两个独立出站通道分别连接 Mac 与 H20。iOS 钥匙串、Mac 钥匙串和 Android WebView 私有站点存储支持一次配对后重连。Android 提供可安装的测试 APK，聊天页面与手机网页共用实现 | 0.4 的 iPhone 开发签名和 Android APK 签名已通过，交付时两台真机均不可用。已有 iPhone 上的旧版此前已安装并配对 |
| Mac 离线 | 暂停并确认 Mac 上报进程离线，测试客户端经公网 VPS 重新读两个 H20 会话，分别发送消息并引导当前轮；原生历史包含 Codex 的 GUIDE-f2c6aa85 和 DSH 的 GUIDE-3b05f3d7。随后恢复 Mac 上报并确认两台机器在线 | 这次隔离的是 Mac 的上报服务。物理合盖、手机蜂窝网络和真机系统行为，按用户安排另行验收 |
| 用量、上下文、性能 | 展示原生 token 数、缓存读取与命中率、窗口、可用的 DSH 压力值及下次输入预测。DSH 在有时间戳时显示 step 开始到首个流事件的时间、以及首个流事件到结算的输出速率。实测窗口 1,024,000、一次实际输入 20,683 | 流事件可含思考及工具调用；未记录时间时不显示速度，输入与窗口之比独立标示 |
| 订阅与费用 | Codex 原生账户返回额度窗口。Claude 支持原生限额事件、可选 statusLine 用量与近期 OpenUsage 快照；Antigravity 可读取本机已有的 OpenUsage 快照。DSH 按 provider/model、阶梯和缓存时长按当前价估算，缺价单独标记 | 本机 Claude 快照已过期，未验证当期订阅百分比；Antigravity 无可用快照。费用属于按当前价格回算的会话估计，未与个人账单对账 |
| 客户端布局 | Mac 使用左侧最近/分组、主区聊天及可展开详情。iPhone 和 Android 均从最近会话进入，支持逐层分组、模型设置、折叠执行步骤、统计明细及本页变更 | 0.5.1 已构建 iPhone 开发签名包和内置聊天界面的 Android APK。已用 iOS 视图预览和移动尺寸 Chromium 检查布局；新版本仍待手机真机验收 |

## DSH 定价

在 Mac 的 DSH 会话打开「下一轮设置」，选中模型，展开「自接模型单价」。已有 DSH 配置可直接读取。可在 Mac 用独立 maas CLI 按服务 ID 预填常规平台价，在保存前核对供应商、规格并补全适用的缓存时长价。保存作用于所选机器上的 provider/model。未返回缓存时长的用量单独计为覆盖不完整。

这次核对了 Mac 已配置、且 H20 原生目录也返回的七条路由。H20 上的价目存入该用户的私有状态目录。Neon 已核对普通缓存写入，Opus 另核对 5 分钟和 60 分钟两档。GPT 路由已核对上下文阶梯。不同服务 ID 可以对应不同供应商或规格，名称相同不自动替换路由。

已对同一条 H20 验收会话核对计价覆盖。后续消息、价格编辑和补录 token 都可能改变估算。[DSH 定价配置说明](https://github.com/qingchanghan/deepseek-harness/blob/codex/h20-remote-management/packages/client/ui-chat/README.md)
