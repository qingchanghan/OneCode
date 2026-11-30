# HarnessDesk

一个在 Mac 上查看本机和 SSH 开发机会话的原型。侧栏顶部可切换机器、Agent、项目三种视图，搜索会话标题或目录。初版使用用户现有的 OpenSSH 配置。主机直接读取其本地原生记录，无需安装 Kiteline。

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

## 当前可用

- 搜索 Claude Code、Codex、DeepSeek Harness、Antigravity 在两类主机上的历史索引，包含已结束会话。侧栏始终展示主机和 Agent。项目按设备及完整目录分组。
- 浏览对话。客户端选中一条会话后约每三秒轮询，SSH 耗时另计。只提取受支持的原生消息类型，包括文本、部分工具事件和 Codex 公开的思考摘要。
- 标题下显示最近一次原生用量。Codex、Claude Code、DeepSeek 可显示输入和输出 token，以及字段足够时的缓存命中率。Codex 上报窗口容量时也会显示。用量对应最近一次原生报告。
- 向原生服务已经接入的 Codex、DeepSeek 对话发文本。在原生服务报告运行中时可以选择「引导当前轮」。DeepSeek 还支持「排到下一轮」。使用原生服务自身的权限决策。
- Mac 上的 Codex 实时接口未开放时仍可浏览历史。支持原生队列的本地 Codex 可通过「加入 Codex 队列」保存下一条留言，打开历史不会启动新一轮。
- Codex 使用已有 app-server Unix socket；DeepSeek 使用运行中 Web Host 发布给当前用户的实例描述和原生登录流程。实时命令在会话所在的主机执行。
- 索引由各产品能访问的数据决定。Codex 读取原生 state 数据库，旧 JSONL 缺失时从分页历史数据库读取正文，Claude 读取项目 JSONL，DeepSeek 读取已落盘的会话及标题投影，Antigravity 读取各产品的 summaries 数据库。正文文件缺失时界面会显示原因。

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
