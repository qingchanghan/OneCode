# HarnessDesk 需求与验收

2026 年 11 月 30 日。Mac 交付版本 0.3，iPhone 当前版本 0.2.2。两端先前已有的功能与本次 Mac 改动分别列出。

| 最初的需求 | 当前能用的部分 | 缺口或验收边界 |
|---|---|---|
| 1. Mac 浏览本机和 SSH 机器的四种历史 | Mac 通过 OpenSSH 连接 H20，能列出 Codex、Claude Code、DeepSeek Harness、Antigravity。可读取可用的原生索引、正文和分页记录 | 原生产品只留下索引或已清理正文时只能展示索引。尚无全量完整率验收 |
| 2. 原生会话双端收发 | 已验证 H20 上已接入的 Codex、DeepSeek Harness 会话可以双端查看和操作。HarnessDesk 周期读取原生历史，前台刷新间隔约三秒，另加网络及读取耗时 | 尚无逐 token 推送。当前版本的本机 Codex Desktop 对接测试未通过，Mac 界面只读；Claude Code、Antigravity 已有会话也只读 |
| 3. 按机器、项目、Agent 分组 | 两端可按点击顺序叠加三层分组，跨机同名项目按机器和完整路径区分 | Mac 可在「最近」和「分组浏览」间切换 |
| 4. 切换模型、思考强度、Codex 速度 | 尚未实现 | 未提供能向原生服务写入并确认生效的控件 |
| 5. 代码修改、HTML、Markdown、图片内嵌 | Mac 支持基础 Markdown、代码块、常见管道表格；部分 Codex 原生分页历史含文件路径和补丁，可展开查看。手机已发布版本支持基础 Markdown、代码块 | HTML 沙箱预览、图片正文、跨来源的完整变更视图尚未实现。当前图片事件只显示附件提示 |
| 6. 原生过程、工具、thinking、goal | 可用来源的公开思考摘要、工具调用、结果和中间进展可展开；Mac 长输出可单独展开 | 各 Agent 的事件覆盖不一致，goal 未接入 |
| 7. 发送图片 | 尚未实现 | 当前消息输入仅支持文本 |
| 8. 手机经中转操控 Linux 和 Mac | 原生 iOS 与手机网页经 VPS 访问 H20 上的 Codex、DeepSeek；H20 独立出站。已有配对可自动恢复，也可使用个人令牌 | Mac 主动上报和多主机手机切换尚未交付。Android 只有网页入口，原生 App、Android 真机和 Mac 物理合盖验收尚缺 |
| 9. 参考 T3 Code 的客户端体验 | Mac 0.3 进入对话、侧栏最近/分组、可收起侧栏、详情按需打开。iPhone 0.2.2 已有可叠加分组 | iPhone 的最近会话首页和独立分组入口排在 Mac 体验确认之后；视觉体验由实际使用验收 |
| 10. 用量和性能 | 有原生计数时展示输入、输出 token、缓存命中及上下文窗口容量；按会话和来源取最近一次报告 | 尚无可靠 TTFT、吞吐、上下文实际占用、三种产品订阅额度和 DeepSeek 自接模型费用 |
| 追加：对话引导 | H20 Codex、DeepSeek 已做过运行中补充消息与最终回复核对。Codex 使用原生轮次 ID | 本机 Codex Desktop 未通过同轮控制验收 |
| 追加：新增会话 | Mac 提供机器、Agent、项目路径选择，支持本地目录面板和 SSH 目录浏览。Codex、DeepSeek 允许空会话；Claude、Antigravity CLI 通过首条消息建立会话 | 依赖所选机器的原生运行时和登录状态。本机 Codex 新建后在 HarnessDesk 阅读。iPhone 暂无创建入口 |

## 本次 Mac 验收

从已安装的 Mac 0.3 点「新建会话」，选 H20、Codex 和测试项目，提交后在最近列表和主区核对了同一条新记录，输入框可用。本机与 H20 分别创建 Codex、DeepSeek Harness，会话 ID 与所选机器原生索引、项目目录相符。新建的 H20 Codex 会话接收了第一条消息和当前轮引导，原生历史出现了引导要求的回复。H20 的 Claude Code 完成首轮并写入历史。本机 Claude CLI 报未登录，原生写下了带认证错误的会话。H20 的 Antigravity CLI 返回登录错误，本机未找到独立的 agy CLI；这两项尚未验证成功的首轮。

本机 Codex Desktop 26.1120.50957 的共享控制端点缺失，现有 IPC socket 拒绝连接。使用同一份历史目录的另一份官方 app-server 没有加载 Desktop 正在运行的会话。对专用临时会话的直发和引导测试均未进入原生轮次。
