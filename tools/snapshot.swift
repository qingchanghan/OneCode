// Offscreen renderer for shared conversation views. Draws real AppKit hosting
// views into PNG files, so layout can be inspected without screen recording.
//   make snapshots   →   .build/snapshots/*.png
import AppKit
import SwiftUI

extension Bundle { static var module: Bundle { Bundle(url: URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()) ?? .main } }
enum ClientError: LocalizedError { case message(String) }
enum Worker {
    static func call<T: Decodable>(_ args: [String], input: String = "") async throws -> T { throw ClientError.message("offline") }
}

@MainActor func render<V: View>(_ view: V, width: CGFloat, height: CGFloat? = nil, dark: Bool = false, to name: String) {
    let host = NSHostingView(rootView: view.frame(width: width).fixedSize(horizontal: false, vertical: height == nil)
        .background(DeskInk.paper(dark ? .dark : .light)).environment(\.colorScheme, dark ? .dark : .light))
    host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
    let size = height.map { CGSize(width: width, height: $0) } ?? host.fittingSize
    let window = NSWindow(contentRect: CGRect(origin: CGPoint(x: -10000, y: -10000), size: size), styleMask: [.borderless], backing: .buffered, defer: false)
    window.contentView = host
    window.appearance = host.appearance
    host.frame = CGRect(origin: .zero, size: size)
    host.layoutSubtreeIfNeeded()
    RunLoop.main.run(until: Date().addingTimeInterval(0.25))
    host.layoutSubtreeIfNeeded()
    guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
    host.cacheDisplay(in: host.bounds, to: rep)
    let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ".build/snapshots")
    try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent(name + ".png"))
    print("wrote", name, Int(size.width), "x", Int(size.height))
}

let markdown = """
## 结论

现在会话切换时会**先显示缓存**，再在后台确认原生记录。详见 [交接文档](https://example.com/handoff) 或 https://github.com/qingchanghan/OneCode 。

1. 第一项，包含 `inline code` 与 *强调*
2. 第二项
   - 嵌套的无序项
   - 另一个嵌套项，带一段比较长的文字用来测试换行是否会和项目符号正确对齐，而不是跑到最左边
3. 第三项

- [x] 已完成的任务
- [ ] 待验收的任务

> 引用块：原生端批量落盘时，另一端也可能分批看到更新。
> 第二行引用

| Agent | 历史 | 发送 |
| :--- | :---: | ---: |
| Codex | 可浏览 | 已实测 |
| DSH | 可浏览 | 引导 \\| 排队 |
| Claude Code | 可浏览 |

---

### 代码

```swift
// Show the cached page first
let cache = ConversationCache.shared
if let entry = cache.entry(key), entry.history.items.count > 0 {
    cache.store(key, history: page)   // refresh
}
```

```python
def fit(width: int, height: int) -> tuple[int, int]:
    # Keep aspect ratio within 300 x 220.
    scale = min(300 / width, 220 / height, 1.0)
    return round(width * scale), round(height * scale)
```

```bash
# rebuild and install
make app && ditto .build/OneCode.app ~/Applications/OneCode.app
```

最后一段文字。
"""

func event(_ kind: String, _ text: String, _ configure: (inout Event) -> Void = { _ in }) -> Event {
    var e = Event(kind: kind, text: text, truncated: false, turnId: "t1", turnDurationMs: 83_000)
    configure(&e); return e
}

enum OneCodeSnapshots {}
extension OneCodeSnapshots { @MainActor static func main() {
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.prohibited)
    render(MessageRow(event: event("assistant", markdown)).padding(24), width: 760, to: "markdown-light")
    render(MessageRow(event: event("assistant", markdown)).padding(24), width: 760, dark: true, to: "markdown-dark")
    let steps: [Event] = [
        event("tool", "bash") { $0.toolName = "bash"; $0.callID = "a"; $0.command = "git status -sb\ngit log -1 --oneline"; $0.summary = "Check baseline of both repos" },
        event("tool", "## main...origin/main\n8d1ab40 Bring the conversation-first workspace", { $0.activityType = "result"; $0.callID = "a" }),
        event("tool", "read") { $0.toolName = "read"; $0.callID = "b"; $0.subject = "/Users/me/OneCode/Sources/HarnessDesk/HarnessDesk.swift" },
        event("tool", "<path>…</path>", { $0.activityType = "result"; $0.callID = "b" }),
        event("tool", "skill") { $0.toolName = "skill"; $0.callID = "c"; $0.subject = "tars-stages" },
        event("tool", "bash") { $0.toolName = "bash"; $0.callID = "d" },
        event("summary", "先读缓存逻辑，再改模型面板"),
        event("tool", "exec") { $0.toolName = "exec"; $0.callID = "e"; $0.command = "await tools.exec_command({cmd:`make app`})"; $0.subject = "make app"; $0.toolStatus = "failed" },
    ]
    render(VStack(alignment: .leading, spacing: 18) {
        TranscriptView(events: [event("user", "看一下这个会话")] + steps + [event("assistant", "已完成，**三处**改动。")], start: 0, agent: "DeepSeek Harness")
    }.padding(24), width: 760, to: "transcript-collapsed")
    render(TranscriptView(events: steps, start: 0, agent: "Codex", expandAll: true).padding(24), width: 760, to: "transcript-expanded")
    render(ExpandedTranscript(events: steps).padding(24), width: 760, to: "step-titles")
    let info = try! JSONDecoder().decode(NativeInfo.self, from: Data("""
    {"model":"gpt-6.2-sol","effort":"max","serviceTier":null,"models":[
     {"model":"gpt-6.2-sol","label":"GPT-6.2-Sol","efforts":["low","medium","high","xhigh","max","ultra"],"tiers":["priority","ultrafast"],"defaultEffort":"low","isDefault":true},
     {"model":"gpt-6.2-astra","label":"GPT-6.2-Astra","efforts":["low","medium","high","xhigh","max","ultra"],"tiers":["priority","ultrafast"],"defaultEffort":"low","isDefault":false},
     {"model":"gpt-6.1-terra","label":"GPT-6.1 Terra","efforts":["low","medium","high","xhigh","max","ultra"],"tiers":["priority"],"defaultEffort":"low"},
     {"model":"gpt-6-luna","label":"GPT-6-Luna","efforts":["low","medium","high","xhigh","max"],"tiers":["priority"],"defaultEffort":"medium"}]}
    """.utf8))
    render(TurnSettings(info: info, host: "local", options: .constant(TurnOptions())), width: 320, to: "model-codex")
    render(TurnSettings(info: info, host: "local", options: .constant(TurnOptions(model: "gpt-6.2-astra", effort: "high", serviceTier: "priority"))), width: 320, dark: true, to: "model-codex-dark")
    let dsh = try! JSONDecoder().decode(NativeInfo.self, from: Data("""
    {"model":"claude-opus-5-5","provider":"anthropic","effort":"xhigh","models":[
     {"model":"GPT-5.6 Sol","provider":"maas","label":"GPT-5.6 Sol","efforts":[],"tiers":[]},
     {"model":"deepseek-v4.1-flash-1017","provider":"maas-internal","label":"deepseek-v4.1-flash-1017","efforts":["off","low","medium","high"],"tiers":[]},
     {"model":"gemini-4-neon","provider":"google","label":"Gemini 4 Neon","efforts":["low","medium","high","xhigh"],"tiers":[]},
     {"model":"gemini-4-argon","provider":"google","label":"Gemini 4 Argon","efforts":["low","medium","high"],"tiers":[]},
     {"model":"claude-opus-5-5","provider":"anthropic","label":"Claude Opus 5.5","efforts":["low","medium","high","xhigh","max"],"tiers":[]},
     {"model":"qwen4-max","provider":"maas-qwen","label":"Qwen4-Max","efforts":["off","high"],"tiers":[]},
     {"model":"gemini-4-carbon","provider":"google","label":"Gemini 4 Carbon","efforts":["low","medium","high"],"tiers":[]},
     {"model":"gemini-4-zinc","provider":"google","label":"Gemini 4 Zinc","efforts":["low","high"],"tiers":[]}]}
    """.utf8))
    render(TurnSettings(info: dsh, host: "local", options: .constant(TurnOptions())), width: 320, to: "model-dsh")
    let metrics = try! JSONDecoder().decode(SessionMetrics.self, from: Data("""
    {"activity":{"turns":39,"steps":1288,"llmMs":18363351,"decodeMs":18363351,"decodeTokens":571759,"decodeBasis":"response","toolMs":2366694,"turnMs":21991151},
     "tokens":{"total":120000000,"prompt":119000000,"counts":{"input":4000000,"cacheRead":115000000,"output":1000000}},"context":{"used":120000,"window":258400}}
    """.utf8))
    render(ConversationStatusBar(metrics: metrics, loading: false).padding(.horizontal, 24), width: 760, height: 40, to: "statusbar-codex")
}}

private struct ExpandedTranscript: View {
    let events: [Event]
    var body: some View {
        let block = ActivityBlock(id: 0, events: events, isProcess: true)
        VStack(alignment: .leading, spacing: 6) {
            ForEach(ActivityStep.group(block)) { step in
                HStack(spacing: 7) {
                    Image(systemName: step.symbol).frame(width: 16)
                    if let name = step.name { Text(verbatim: name).foregroundStyle(.tertiary) }
                    if step.name == nil || step.title != step.name { Text(verbatim: step.title).foregroundStyle(.secondary).lineLimit(1) }
                    Spacer()
                    Text(step.output.isEmpty ? "（无输出）" : String(step.output.prefix(40))).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
        }.font(.system(size: 12, design: .monospaced))
    }
}

@main enum Snapshots { @MainActor static func main() { OneCodeSnapshots.main() } }
