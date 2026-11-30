# HarnessDesk 设计与验收

2026-11-30 的研发基线。首批原生会话双向验收同时覆盖 H20 Codex 与 DeepSeek Harness。项目目录中的 Swift 和采集程序是可运行原型。以下单独列出产品目标和验收条件。

## H20 原型实测 · 2026-11-30

Mac 略过 Kiteline 直接经 SSH 连接 devbox。一次索引快照共 613 条，八种「主机 × 产品」组合都抽查过至少一条有正文的会话。

| 主机 | Codex | DeepSeek Harness | Claude Code | Antigravity |
| --- | ---: | ---: | ---: | ---: |
| Mac | 148 | 31 | 36 | 1 |
| devbox | 321 | 69 | 4 | 3 |

| H20 同一会话 | HarnessDesk 发，原生端看 | 原生端发，HarnessDesk 看 | 轮中引导 |
| --- | --- | --- | --- |
| Codex Desktop「回复 READY-1244」 | 用户确认 Mac 上保持打开的原生窗口自动出现「云杉-462」 | 用户从该窗口发送「只回复 白帆-731」。HarnessDesk 的会话视图核对到用户原文与助手回复「白帆-731」 | 原生服务接受针对活动轮次的引导，助手输出指定标记 HD-CX-STEER-1130 |
| DeepSeek Harness「DSH双端同步验收测试」 | 在原生窗口打开后用 HarnessDesk 发送。保持原生窗口不操作，观察到请求和回复 TIDE-9264 | 从原生窗口发送 HD-NATIVE-DS-42，已打开的 HarnessDesk 自动显示用户消息与助手回复 | 运行期间服务接受 steer，助手在完成当时已开始的输出后采用引导，回复 HD-DS-STEER-B |

HarnessDesk 选中会话后每次读取结束等待约三秒再读，SSH 延迟另计。上述标记用于验收消息与回复可见性。逐 token 推送、断网补偿和并发引导仍需独立验收。Claude Code 与 Antigravity 本版只开放历史浏览；手机与 VPS 是后续交付。

## 主机与会话身份

Mac 客户端用 SSH 管理 Linux 来源，也能读取本机。正式版为每个来源分配持久主机公钥 ID，SSH 别名作为显示名称；会话主键由来源、产品和原生会话 ID 组成。Mac 原生 App 打开的远程视图可以记录为同一会话的另一条接入路径。只有双方明确提供相同 owner ID 和原生 ID 才合并。目录、标题相同都不足以判同。当前原型按选定来源读其本地存储，以 SSH 别名标记主机。支持已结束、运行中、已归档的原生历史；格式版本、读权限、历史清理及未落盘的数据须在索引覆盖率中体现。生产索引应增量更新，跨分页续传，保留时间、原生分支和子会话关系。

## 原生控制与兼容性

优先使用原生会话拥有者的协议。另一种可行途径是由原生 harness 主动安装协作插件并发布受控接口。第三种是用共享 PTY 运行 CLI；这条路径可用于自建终端会话，对独立桌面聊天视图要单独验收。直接修改历史文件会产生界面状态、审批与执行状态不一致的问题。

| 产品 | 历史来源 | 双端及控制策略 | 验收界限 |
| --- | --- | --- | --- |
| Codex | 状态索引、rollout | 已加载线程的 app-server，原生 turn/start、turn/steer，后续订阅原生事件 | Mac Desktop、TUI 和独占桌面线程分别测试；连接不到 owner 时显示具体原因 |
| DeepSeek Harness | sessions、投影缓存 | 当前运行的 Web Host，指令和增量订阅均路由给同一 session | 本地定制版与 H20 的线上版本分开跑回归；SDK 新进程独立于已经打开的 Web Host |
| Claude Code | 项目 transcript | 评估用户授权的原生插件与受管 CLI。Agent SDK resume 可作为历史续聊候选 | 必须证明原窗口在无刷新时更新；resume 成功只证明可续聊 |
| Antigravity | CLI、桌面与 IDE 的 summaries 和 transcript | 先评估 agy ACP 的新开与恢复，再验证桌面 owner 是否有公开的接入点 | CLI ACP 与官方 Remote Control 提供的能力分别测试；独立 Desktop 暂按历史阅读 |

## 指令、引导与多端一致性

普通消息可开始一轮；引导携带补充约束并指向当前轮；排队在下一轮消费。客户端应分别显示可用操作，以及“发送中、原生已接收、已进入当前轮、失败或结果未知”。同一会话只设一个原生执行者，多个客户端订阅同一事件流。Codex 引导带 expectedTurnId；DeepSeek 的当前原生接口以 session 和 mode 定位，请求没有原生的目标轮次前置条件。UI 应显示各端语义差异。服务端重连通过事件序号补齐，动作带客户端幂等 ID；未确认的写入不自动重试。并发、轮次刚结束、取消、权限确认和附件传输须各有回归。

模型、思考强度、服务等级按具体模型、账户、来源、会话和版本发现；确认究竟是会话默认、下一轮还是当前轮生效。Codex 与 DeepSeek 作为控制验收必选项。Codex 使用原生模型列表、支持的 reasoning effort 和服务等级，Fast 根据实际账户可用性展示。DeepSeek 使用原生模型目录及其 reasoning 配置。任何更改均需要原生读回或下一轮事件证据。原型尚未开放这些设置。

## 桌面与手机

Mac 每台主机只运行一份适配服务。正式版 Linux 通过用户级服务开机自启；Mac 用登录项运行。两端各自向 VPS 主动建立出站加密连接，手机根据主机身份选路。VPS 中转密文和在线状态，端到端设备配对、撤销、序号防重放和断线补拉纳入第一版中转协议。每次投递先核对目标主机和会话。掉线的主机显示最后同步时间，恢复后先对账，再由用户确认结果未知的指令。Mac 睡眠时 H20 仍需能独立联网访问 VPS。若公司网络要求代理或阻断该出口，需用允许的网络路径并实测。iOS/Android UI 共用事件和附件协议；建议移动 App 共享 React Native 代码，明确后台挂起、重连和推送的边界。VPS 地址、部署窗口、设备配对等到上线阶段再提供，源码库不保存凭据。

## 时间线与附件

事件的稳定 ID 由来源、会话和原生事件位置构成。正文、公开 reasoning 摘要、工具调用与结果、goal、用量、diff 和附件有独立类型，可关联同一轮。仅展示提供方对客户端公开的思考内容；遇到加密或缺失内容标明可用性。Markdown 禁止执行原始脚本，HTML 在隔离预览中打开。代码改动基于原生补丁或有明确基准的文件差异。图片通过内容哈希、大小和 MIME 校验去重，发到实际执行主机再转为原生输入，已发送附件和回复都应在另一端可见。界面参考 T3 Code 的信息层级，侧栏按主机、项目或 Agent 浏览，正文保持足够宽度。

## 指标

原型已接入 Codex、Claude Code 和 DeepSeek 最近一次上报的 token 用量。可用时显示输入、输出、缓存命中率和 Codex 报告的上下文容量。DeepSeek 按精确总量减输出求输入分母，或使用齐备的输入分项。Claude 的输入包含新输入、缓存读和缓存写；缺少分母时只展示可确认的计数。窗口容量与当前占用是两个独立指标。[Claude 缓存计数文档](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)

保留 provider 原始口径和采样时间。Token 区分输入、输出、缓存读取与写入；上下文显示当前占用、窗口和压缩边界。Cache 命中率须明确输入分母是否已包含 cached tokens。模型 TTFT 需要推理请求开始与首个可见文本 token 时间；发消息到首屏可见的端到端时间另列。输出吞吐需要输出 token 数和同一轮的实际生成时长。历史记录缺测显示“未提供”。订阅额度显示账户、窗口和重置时间，通过用户授权、提供方允许的配额入口采集。自接模型按版本化输入、输出、缓存单价估算，带币种、计费单位、价格生效时间；回执实付与估算分列。本机 openusage 仓库可做数据源和口径调研。

## 交付与验收

1. 四种来源的历史在 Mac 与 H20 上均可查到，按设备、项目、Agent 可切换。选取已关闭、已归档、同名跨机、旧版压缩文件做回归。会话标题、正文与图片始终留在用户授权的设备间。
2. Codex 和 DeepSeek 各在 H20 打开一个专用会话。原生窗口与 HarnessDesk 各发一个唯一标记；另一端须无刷新出现用户消息与助手回复。流式首块、完成时间、重复和丢失分别记录。测试发送与轮中引导是两项不同验收。
3. 在长轮次中途引导，观察原生确认与助手采用约束；两端同时提交、结束后引导及断线重发均需检查。模型、思考等级、Codex 速度、图片各走一次双端实测。
4. 手机经 VPS 分别访问 Mac 和 Linux。让 Mac 确实离线，手机向 H20 发送图文、接收工具审批、回复并查历史；Mac 重新上线后补齐事件。没有真实设备测试前不标记上线完成。

参考材料包括 [T3 Code](https://github.com/pingdotgg/t3code)、[Claude Code Remote Control](https://code.claude.com/docs/en/remote-control)、[Antigravity ACP](https://antigravity.google/docs/cli/acp/)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。Codex 字段以安装版本生成的 app-server JSON Schema 为准；DeepSeek 的远程路由以本地定制仓库的 remote-hosts 包及安装实例为准。
