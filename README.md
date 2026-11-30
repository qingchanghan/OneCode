# HarnessDesk

Mac、iPhone 与 Android 上的原生开发会话管理工具。侧栏顶部可按点选顺序叠加机器、Agent、项目分组，搜索会话标题或目录。初版使用用户现有的 OpenSSH 配置。主机直接读取其本地原生记录，无需安装 Kiteline。

## 打开 Mac 客户端

在仓库目录执行以下命令。

```sh
make app
open .build/HarnessDesk.app
```

在左下角选「连接 SSH 主机」，填入已配置并能免交互登录的 SSH 别名，例如 `devbox`。也可以在首次启动时传入别名。

```sh
open .build/HarnessDesk.app --args --ssh devbox
```

开发时需要 Swift 5.9 或更新的工具链。读取历史需每台来源主机有 Node.js 22.15 或支持内置 SQLite 与 Zstandard 的更新版本；本次验证版本为 22.22/22.23。Mac 的控制脚本使用系统 Python 3。Codex 和 DeepSeek 的在线控制还需来源主机的 Python 有 aiohttp。SSH 上优先用 python3.9，再尝试 python3。

## Mac 工作区

打开 Mac 客户端后会回到上次选中的对话。侧栏可搜索最近会话或逐层浏览机器、Agent 和项目。右上角的会话详情显示机器、项目、连接状态及可用的原生用量。

点侧栏顶部的写作图标或按 ⇧⌘N 新建会话。选定机器和 Agent 后可选最近项目、直接填写绝对路径或浏览目录。Codex、DeepSeek 创建空会话；Claude Code 和 Antigravity 使用所选主机的原生 CLI 处理首条消息，需要有效登录。SSH Codex 使用所选主机的现有 daemon，DeepSeek 使用原生 Web Host。

[原始需求的逐项验收和缺口](docs/requirements-status.md)

## 当前可用

- 搜索 Claude Code、Codex、DeepSeek Harness、Antigravity 在两类主机上的历史索引，包含已结束会话。侧栏始终展示主机和 Agent。项目按设备及完整目录分组。
- 浏览对话。选中的会话通过文件变更通知与短时重读更新，SSH 和中转耗时另计。只提取受支持的原生消息类型，包括文本、部分工具事件和 Codex 公开的思考摘要。
- Mac 的会话详情显示最近一次原生用量。Codex、Claude Code、DeepSeek 可显示输入和输出 token，以及字段足够时的缓存命中率。Codex 上报窗口容量时也会显示。用量对应最近一次原生报告。
- 向原生服务已经接入的 Codex、DeepSeek 对话发送文字和图片，按原生目录设置模型、思考强度与 Codex 速度。在原生服务报告运行中时可以选择「引导当前轮」。DeepSeek 还支持「排到下一轮」。使用原生服务自身的权限决策。
- Mac 客户端中的本机 Codex 会话仅供阅读，实时回复和引导在原生 Codex Desktop 中操作。
- Codex 使用已有 app-server Unix socket；DeepSeek 使用运行中 Web Host 发布给当前用户的实例描述和原生登录流程。实时命令在会话所在的主机执行。
- 索引由各产品能访问的数据决定。Codex 读取原生 state 数据库，旧 JSONL 缺失时从分页历史数据库读取正文，Claude 读取项目 JSONL，DeepSeek 读取已落盘的会话及标题投影，Antigravity 读取各产品的 summaries 数据库。正文文件缺失时界面会显示原因。

Mac 的 DSH 会话支持按 provider 和模型维护价格。「下一轮设置 → 自接模型单价」可通过本机 maas CLI 按服务 ID 导入常规在线价格及上下文阶梯。币种和计量单位在入库前归一化，适用的 5 分钟、60 分钟缓存价可从 RTH 网页补全。会话详情显示费用估算、未完整计价的调用及可用的原生性能指标。

Claude Code 可选用其官方 statusLine 数据源采集额度。在已有的 statusLine 命令前用 `python3 /绝对路径/claude_meter.py --pass-through |` 串接，沿用后面的原命令；独立使用时省略 `--pass-through`。脚本只存当前窗口的百分比和重置时间。应用还支持本机 OpenUsage 的新鲜额度快照。[Claude Code 状态栏字段](https://code.claude.com/docs/en/statusline)

## 命令行

```sh
H=Sources/HarnessDesk/Resources/hdesk.py
python3 "$H" --host local --host devbox list
python3 "$H" --host devbox history Codex THREAD_ID
python3 "$H" --host devbox status "DeepSeek Harness" SESSION_ID
printf %s '补充约束：仅运行单元测试' | python3 "$H" --host devbox steer Codex THREAD_ID
```

`send` 和 `steer` 从标准输入读取文本。投递状态不确定时请先核对原生记录，避免重复发送。

完整能力、原生客户端验收与手机中转协议见 [设计与验收](docs/plans/2026-11-30-harnessdesk-design.md)。

手机网页、中转部署、配对步骤及 H20 网络实测见 [手机远控](mobile/README.md)。

原生 iPhone 客户端位于 [HarnessDeskPhone.xcodeproj](ios/HarnessDeskPhone.xcodeproj)，支持 iOS 18 及以上。连接自己的 iPhone 时，按[真机运行说明](mobile/README.md#在自己的-iphone-上运行)完成签名与配对。

Mac 和 iPhone 的会话页支持切换机器、Agent、项目，按最近活动排列分组。聊天中的工具事件、公开的思考内容和已标注的中间进展合并为可展开的执行过程。Mac 侧栏底部的手机按钮可导入配对文件并复制连接令牌。
