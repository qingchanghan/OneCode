import SwiftUI
import AppKit
import UniformTypeIdentifiers

struct Conversation: View {
    let session: Session
    let sidebarVisible: Bool
    let toggleSidebar: () -> Void
    let changesVisible: Bool
    let toggleChanges: () -> Void
    var openFile: ((FilePreviewTarget) -> Void)? = nil
    var newInProject: (() -> Void)? = nil

    init(session: Session, sidebarVisible: Bool, toggleSidebar: @escaping () -> Void,
         changesVisible: Bool = false, toggleChanges: @escaping () -> Void,
         openFile: ((FilePreviewTarget) -> Void)? = nil,
         newInProject: (() -> Void)? = nil) {
        self.session = session; self.sidebarVisible = sidebarVisible
        self.toggleSidebar = toggleSidebar; self.changesVisible = changesVisible
        self.toggleChanges = toggleChanges; self.openFile = openFile; self.newInProject = newInProject
        let initialDraft = Drafts.load(session.key)
        _draftBox = State(initialValue: DraftController(initialDraft))
        _hasDraftText = State(initialValue: !initialDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        _images = State(initialValue: Drafts.loadImages(session.key))
        if let cached = ConversationCache.shared.entry(session.key) {
            let h = cached.history
            _events = State(initialValue: h.items); _total = State(initialValue: h.total)
            _pageStart = State(initialValue: h.start); _usage = State(initialValue: h.usage)
            _metrics = State(initialValue: h.metrics); _goal = State(initialValue: h.goal)
            _quota = State(initialValue: h.quota); _sourceRevision = State(initialValue: h.revision)
            _todos = State(initialValue: h.todos ?? [])
            _owner = State(initialValue: cached.owner); _nativeInfo = State(initialValue: cached.info)
            _loading = State(initialValue: false)
        }
    }
    @Environment(\.colorScheme) private var scheme
    @State private var events: [Event] = []
    @State private var total = 0
    @State private var before: Int?
    @State private var pageStart = 0
    @State private var owner: Owner?
    @State private var usage: Usage?
    @State private var metrics: SessionMetrics?
    @State private var nativeInfo: NativeInfo?
    @State private var goal: NativeGoal?
    @State private var quota: NativeQuota?
    @State private var todos: [TodoTask] = []
    @State private var settingsOpen = false
    @State private var effortOpen = false
    @State private var viewportWidth: CGFloat = 760
    @State private var infoIssue = ""
    @State private var options = TurnOptions()
    @State private var images = [DraftImage]()
    @AppStorage("conversation.inspector") private var inspector = false
    @State private var loading = true
    @State private var draftBox = DraftController()
    @State private var draftVersion = 0
    @State private var hasDraftText = false
    @State private var previewingDraft = false
    @State private var editorHeight: CGFloat = 22
    @State private var focusToken = 0
    @State private var sending = false
    @State private var feedback: Feedback?
    @State private var trouble = ""
    @State private var ownerError = ""
    @State private var historyRequest = 0
    @State private var sourceRevision: String?
    @State private var revision = 1
    @State private var planMemo = TranscriptPlanMemo()
    @State private var following = true
    @State private var pending = [String]()
    @State private var previewQueued = [QueuedMessage]()
    @State private var liveStream: LiveDelta? = nil
    @AppStorage("reading.size") private var readingSize = 13.0
    @AppStorage("reading.wide") private var wideReading = false
    @State private var finding = false
    @State private var stopping = false
    @State private var findText = ""
    @State private var composerFocused = false
    /// Content has scrolled under the header: show its hairline.
    @State private var scrolledDown = false
    /// How many events existed when the reader left the bottom; more than that means new messages below.
    @State private var seenCount: Int?
    @State private var hitIndex = 0
    @FocusState private var findFocused: Bool
    /// Matches across the whole conversation (event indices, from the host) merged with the loaded page.
    @State private var allHits: [Int]?
    @State private var searchingAll = false
    @State private var pendingJump: Int?
    @State private var jumpToken = 0
    private var hits: [Int] {
        let local = TranscriptView.matches(events, start: pageStart, query: findText)
        guard let allHits else { return local }
        return Array(Set(allHits).union(local)).sorted()
    }
    @State private var scrollRequest = 0
    @Environment(\.openSettings) private var openSettings
    @State private var viewport: CGFloat = 600
    @State private var dropping = false

    private struct Feedback: Equatable { let text: String; let error: Bool }
    private var args: [String] { ["--host", session.host] }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if !trouble.isEmpty && !events.isEmpty {
                Label(trouble, systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(.orange)
                    .lineLimit(2).padding(.horizontal, 16).padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.orange.opacity(0.08))
            }
            HStack(spacing: 0) {
                VStack(spacing: 0) {
                    if finding { findBar }
                    transcript
                    composer
                }
                if inspector {
                    Divider()
                    VStack(spacing: 0) {
                        HStack {
                            Text("会话详情").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.text2(scheme))
                            Spacer()
                            Button { withAnimation(Theme.spring) { inspector = false } } label: {
                                Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                            }.buttonStyle(.plain).help("关闭详情面板")
                        }.padding(.horizontal, 16).padding(.vertical, 10)
                        Divider().opacity(0.6)
                        ScrollView {
                            SessionDetails(machine: session.machine, project: session.project, agent: session.agent,
                                           status: connectionStatus, usage: usage, info: nativeInfo, goal: goal, quota: quota,
                                           issue: infoIssue, contextReading: metrics?.context, sessionID: session.id, metrics: metrics,
                                           copyText: { Clipboard.copy($0) })
                        }
                    }.frame(width: 300).background(DeskInk.shelf(scheme))
                        .task { await loadInfo() }
                        .transition(.move(edge: .trailing))
                }
            }
        }
        .environment(\.localFiles, session.host == "local")
        .environment(\.projectRoot, session.project)
        .environment(\.openLink) { handleLink($0) }
        .environment(\.openCodeComment) { comments, index in
            guard comments.indices.contains(index) else { return }
            let c = comments[index]
            openFile?(FilePreviewTarget(path: c.file, line: c.start > 0 ? c.start : nil,
                                        endLine: c.end > c.start ? c.end : nil,
                                        reviewComments: comments, reviewIndex: index))
        }
        .environment(\.readingSize, CGFloat(readingSize))
        .environment(\.compose, canWrite ? { text in
            let next = draftBox.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : draftBox.text + "\n" + text
            setDraftProgrammatically(next)
            focusToken += 1
        } : nil)
        .environment(\.sessionImage) { ref in
            if let native = ref.nativeId { return try await Worker.call(args + ["attachment", session.agent, session.id, native]) }
            return try await Worker.call(args + ["image", session.agent, session.id, String(ref.index), String(ref.part)])
        }
        .task(id: owner?.connected) {
            if owner?.connected == true && nativeInfo == nil { await loadInfo() }
        }
        .task {
            // If a freshly cached page is already painted, let the UI finish its switch frame cleanly
            // before sending the initial RPC over the persistent channel.
            if !events.isEmpty && owner?.running != true,
               let cached = ConversationCache.shared.entry(session.key),
               Date().timeIntervalSince(cached.stamp) < 8 {
                try? await Task.sleep(nanoseconds: 120_000_000)
            }
            await refresh(waitForChange: false)
            guard !Task.isCancelled else { return }

            // Real-time push stream over the persistent host.mjs --daemon pipe (instant fs.watch updates, zero polling!).
            let pushTask = Task {
                let stream = HostConnectionPool.shared.subscribeHistory(
                    host: session.host, agent: session.agent, id: session.id, limit: 300, after: sourceRevision
                )
                for await h in stream {
                    guard !Task.isCancelled else { return }
                    if before == nil {
                        applyHistory(h, cursor: nil)
                        if session.canControl { await refreshStatus() }
                    }
                }
            }
            // Real-time token-by-token live stream over live.py --daemon (DSH /api/remote.mux & Codex app-server WebSocket).
            let deltaTask = Task {
                guard (session.agent == "DeepSeek Harness" || session.agent == "Codex") && session.canControl else { return }
                let stream = HostConnectionPool.shared.subscribeStream(host: session.host, agent: session.agent, id: session.id)
                var lastPaint = Date.distantPast
                for await delta in stream {
                    guard !Task.isCancelled else { return }
                    if delta.active || !delta.text.isEmpty || !delta.reasoning.isEmpty {
                        // Throttle full MarkdownView streaming repaints (120 ms idle, 220 ms while actively typing)
                        // so macOS IME keystrokes always keep 0 ms main-thread priority.
                        let minInterval: TimeInterval = composerFocused ? 0.22 : 0.12
                        let now = Date()
                        if liveStream == nil || now.timeIntervalSince(lastPaint) >= minInterval {
                            lastPaint = now
                            liveStream = delta
                            if following && before == nil { scrollRequest += 1 }
                        }
                    } else {
                        liveStream = nil
                    }
                }
            }
            defer { pushTask.cancel(); deltaTask.cancel() }

            // Lightweight live status heartbeat over persistent live.py --daemon (~15 ms local / ~48 ms H20).
            while !Task.isCancelled {
                let interval: UInt64 = (owner?.running == true || !pending.isEmpty) ? 3_000_000_000 : 10_000_000_000
                do { try await Task.sleep(nanoseconds: interval) } catch { return }
                if !trouble.isEmpty {
                    await refresh(waitForChange: false)
                } else if session.canControl {
                    await refreshStatus()
                }
            }
        }
        .onPasteCommand(of: [.png, .jpeg, .tiff, .image, .fileURL]) { providers in
            guard canWrite else { return }
            _ = accept(providers)
            focusToken += 1
        }
        .onChange(of: images) { _, list in Drafts.saveImages(list, for: session.key) }
        .onDisappear { Drafts.flushNow() }
        .onReceive(NotificationCenter.default.publisher(for: .oneCodeTour)) { note in
            switch note.userInfo?["command"] as? String {
            case "settings": settingsOpen = true
            case "details": inspector = true
            case "grow":
                // Stress test: imitate a streaming reply — new Markdown (a table and code) every 0.3 s.
                let seconds = Double(note.userInfo?["argument"] as? String ?? "") ?? 10
                Task { @MainActor in
                    let end = Date().addingTimeInterval(seconds)
                    var n = 0
                    while Date() < end {
                        n += 1
                        let text = "第 \(n) 段输出\n\n| 列 | 值 |\n|---|---:|\n| a | \(n) |\n| b | \(n * 2) |\n\n```python\nx = \(n)\nprint(x)\n```\n\n" + String(repeating: "继续输出一些文字。", count: n % 7 + 1)
                        let stick = following && before == nil
                        events.append(Event(kind: "assistant", text: text, truncated: false)); revision += 1
                        if stick { scrollRequest += 1 }
                        try? await Task.sleep(nanoseconds: 300_000_000)
                    }
                }
            case "findFirst": hitIndex = 0
            case "find":
                withAnimation(.easeOut(duration: 0.12)) { finding = true }
                findFocused = true
                if let text = note.userInfo?["argument"] as? String, !text.isEmpty { findText = text }
            case "toggleDetails": withAnimation(.easeOut(duration: 0.18)) { inspector.toggle() }
            case "draft": setDraftProgrammatically((note.userInfo?["argument"] as? String ?? "").replacingOccurrences(of: "\\n", with: "\n"))
            case "previewDraft": previewingDraft.toggle()
            case "stop": Task { await interrupt() }
            case "exportTo": try? exportText.write(toFile: note.userInfo?["argument"] as? String ?? "/tmp/onecode-export.md", atomically: true, encoding: .utf8)
            case "quoteLast":
                if canWrite, let last = events.last(where: { $0.kind == "assistant" && !$0.isActivity }) {
                    setDraftProgrammatically(last.text.split(separator: "\n", omittingEmptySubsequences: false).prefix(3).map { "> " + $0 }.joined(separator: "\n") + "\n\n")
                }
            case "send": if canSend { Task { await send(operation, turn: operation == "steer" ? owner?.turn : nil) } }
            case "wideTableTest":
                // Tour acceptance test: inject a 10-column numeric benchmark table in memory only.
                let md = """
                ### 10 列数值压测对比表

                下面对比不同批次下的 `MTP draft decode` 指标，接口见 `https://example.com/bench/sbo-10col`：

                | 配置 / Batch | MTP draft decode | Prefill TTFT (ms) | Decode ITL (ms) | Forward (ms) | Output TPS | KV Hit (%) | SBO Overlap | Copy (ms) | SBO 收益 |
                |---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
                | BS64，随机 token | 1.13 | 124.5 | 8.42 | 21.08 | 7,600 | ≈96.12% | 94.2% | 0.42 | 快 1.24% |
                | BS128，MTP 892 | 2.39 | 189.2 | 10.64 | 31.45 | 14,220 | ≈97.32% | 98.5% | 0.78 | 快 0.95% |
                | BS256，随机 token，固定输入 65,536 | 3.80 | 312.8 | 11.72 | 40.75 | 23,886 | ≈98.42% | 99.6% | 1.10 | 慢 0.72% |
                | BS512，MTP 892 满批 | 3.82 | 540.1 | 15.20 | 58.28 | 33,685 | ≈97.13% | 99.1% | 2.04 | 快 1.48% |
                """
                events.append(Event(kind: "assistant", text: md, truncated: false)); revision += 1; scrollRequest += 1
            case "close": settingsOpen = false; effortOpen = false; inspector = false; finding = false; findText = ""
            case "openLink": if let arg = note.userInfo?["argument"] as? String { handleLink(arg) }
            case "pasteImageTest":
                if let arg = note.userInfo?["argument"] as? String, let data = try? Data(contentsOf: URL(fileURLWithPath: arg)) {
                    addPastedData(data, name: URL(fileURLWithPath: arg).lastPathComponent)
                }
            case "mockQueue":
                if let arg = note.userInfo?["argument"] as? String, !arg.isEmpty {
                    previewQueued = [QueuedMessage(id: "preview-1", text: arg, target: "next-turn")]
                } else {
                    previewQueued = []
                }
            case "mockStream":
                if let arg = note.userInfo?["argument"] as? String, !arg.isEmpty {
                    let decoded = arg.replacingOccurrences(of: "\\n", with: "\n")
                    liveStream = LiveDelta(text: decoded, reasoning: "", active: true)
                    scrollRequest += 1
                } else {
                    liveStream = nil
                }
            case "openFirstComment":
                for ev in events.reversed() where ev.kind == "assistant" {
                    for b in Markdown.blocks(ev.text) {
                        if case .codeComments(let list) = b, let first = list.first {
                            openFile?(FilePreviewTarget(path: first.file, line: first.start > 0 ? first.start : nil,
                                                        endLine: first.end > first.start ? first.end : nil,
                                                        reviewComments: list, reviewIndex: 0))
                            break
                        }
                    }
                }
            default: break
            }
        }
    }

    // MARK: header

    private var header: some View {
        WorkspaceHeader(sidebarVisible: sidebarVisible, title: session.shortTitle, toggleSidebar: toggleSidebar, scrolled: !events.isEmpty,
                        subtitle: {
                            // One style for every fact: small chips, the state last with a live dot.
                            HStack(spacing: 6) {
                                HeaderChip(agent: session.agent, text: session.agent)
                                HeaderChip(symbol: session.host == "local" ? "laptopcomputer" : "server.rack", text: session.machine)
                                if !session.project.isEmpty { HeaderChip(symbol: "folder", text: session.folder).help(session.project) }
                                if session.canControl {
                                    // Running state lives in the sidebar and live status row; header shows calm connection state (Item 21).
                                    HStack(spacing: 4) {
                                        LiveDot(color: statusColor, pulsing: false)
                                        Text(headerStatus)
                                    }.foregroundStyle(Theme.text2(scheme))
                                }
                            }
                        }) {
            if let newInProject, !session.project.isEmpty {
                Button(action: newInProject) { Image(systemName: "plus.bubble") }
                    .buttonStyle(ChromeIconStyle())
                    .help("在此项目新建会话（继承 \(session.machine) · \(session.folder)）")
                    .accessibilityLabel("在此项目新建会话")
            }
            Button(action: toggleChanges) { Image(systemName: "arrow.triangle.branch") }
                .buttonStyle(ChromeIconStyle(active: changesVisible)).help("Git 变更 (⇧⌘D)").accessibilityLabel("Git 变更")
                .disabled(session.project.isEmpty)
            Button { withAnimation(.easeOut(duration: 0.18)) { inspector.toggle() } } label: { Image(systemName: "sidebar.right") }
                .buttonStyle(ChromeIconStyle(active: inspector)).help("会话详情 (⌥⌘I)").accessibilityLabel("会话详情")
            Menu {
                Button("复制本页对话（Markdown）") { Clipboard.copy(transcriptMarkdown) }.disabled(events.isEmpty)
                Button("导出为 Markdown 文件…") { exportMarkdown() }.disabled(events.isEmpty)
                Button("复制最后一条回复") {
                    if let last = events.last(where: { $0.kind == "assistant" && !$0.isActivity }) { Clipboard.copy(last.text) }
                }.disabled(!events.contains { $0.kind == "assistant" && !$0.isActivity })
                Divider()
                if session.host == "local" && session.agent == "Codex" {
                    Button("在 Codex 中继续") { ProjectOpener.codex(sessionId: session.id) }
                    Divider()
                }
                Toggle("宽屏排版（展开长代码与表格）", isOn: $wideReading)
                Divider()
                if session.canControl && !(session.host == "local" && session.agent == "Codex") {
                    Button("重命名…") {
                        NotificationCenter.default.post(name: .oneCodeTour, object: nil, userInfo: ["command": "renameKey", "argument": session.key])
                    }
                    Divider()
                }
                Button("复制会话 ID") { Clipboard.copy(session.id) }
                Button("复制会话标题") { Clipboard.copy(session.shortTitle) }
                if !session.project.isEmpty {
                    Button("复制项目路径") { Clipboard.copy(session.project) }
                    if session.host == "local" {
                        Button("在访达中显示") { NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: session.project) }
                        Button("在终端中打开") { ProjectOpener.terminal(session.project) }
                        if let editor = ProjectOpener.editor {
                            Button("在 \(editor.name) 中打开") { ProjectOpener.open(session.project, with: editor.url) }
                        }
                    } else {
                        Button("复制 SSH 命令") {
                            Clipboard.copy("ssh -t \(session.host) 'cd \(session.project.replacingOccurrences(of: "'", with: "'\\''")) && exec $SHELL -l'")
                        }
                        Button("在终端中 SSH 到项目") { ProjectOpener.ssh(session.host, session.project) }
                    }
                }
                Divider()
                Button("设置…") { openSettings() }
            } label: { Image(systemName: "ellipsis") }.accessibilityLabel("更多操作")
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                .frame(width: 28, height: 28).help("更多").accessibilityLabel("更多")
        }
    }

    private var statusColor: Color {
        if !ownerError.isEmpty { return Theme.warn(scheme) }
        guard let owner else { return Theme.text3(scheme) }
        return owner.connected ? Theme.ok(scheme) : Theme.text3(scheme)
    }
    private var headerStatus: String {
        if !ownerError.isEmpty { return "连接异常" }
        guard let owner else { return "检查连接…" }
        return owner.connected ? "已连接" : "未连接"
    }

    // MARK: export

    private var exportText: String {
        "# \(session.shortTitle)\n\n> \(session.agent) · \(session.machine)" + (session.project.isEmpty ? "" : " · `\(session.project)`") + "\n\n" + transcriptMarkdown
    }

    private func exportMarkdown() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = String(session.shortTitle.replacingOccurrences(of: "/", with: "-").prefix(60)) + ".md"
        panel.allowedContentTypes = [.init(filenameExtension: "md") ?? .plainText]
        panel.canCreateDirectories = true
        let body = exportText
        panel.begin { response in
            guard response == .OK, let url = panel.url else { return }
            do { try body.write(to: url, atomically: true, encoding: .utf8); NSWorkspace.shared.activateFileViewerSelecting([url]) }
            catch { feedback = Feedback(text: error.localizedDescription, error: true) }
        }
    }

    // MARK: find

    private func jump(_ scroll: ScrollViewProxy) {
        guard finding, !hits.isEmpty else { return }
        let id = hits[min(hitIndex, hits.count - 1)]
        if id >= pageStart && id < pageStart + events.count {
            withAnimation(.easeOut(duration: 0.2)) { scroll.scrollTo("block-\(id)", anchor: .center) }
            return
        }
        // An older (or newer) match outside the loaded page: load the page that holds it, then scroll.
        pendingJump = id
        before = id + 150 >= total ? nil : id + 150
        Task {
            await loadHistory()
            jumpToken += 1
        }
    }

    private func searchWholeConversation() async {
        let query = findText.trimmingCharacters(in: .whitespaces)
        guard finding, !query.isEmpty else { allHits = nil; return }
        try? await Task.sleep(nanoseconds: 350_000_000)
        guard !Task.isCancelled, query == findText.trimmingCharacters(in: .whitespaces) else { return }
        searchingAll = true
        defer { searchingAll = false }
        struct Found: Decodable { struct Hit: Decodable { let index: Int }; let hits: [Hit] }
        do {
            let found: Found = try await Worker.call(args + ["search", session.agent, session.id, query])
            guard !Task.isCancelled, query == findText.trimmingCharacters(in: .whitespaces) else { return }
            allHits = found.hits.map(\.index)
            hitIndex = max(0, hits.count - 1)
            if SnapshotTour.requested { print("tour find hits", hits.count, "loaded from", pageStart, "count", events.count, "oldest", hits.first ?? -1) }
        } catch { allHits = nil }   // e.g. Codex database-only sessions: keep the page search
    }

    private var findBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("在此会话中查找", text: $findText).textFieldStyle(.plain).focused($findFocused)
                .onSubmit { if !hits.isEmpty { hitIndex = (hitIndex - 1 + hits.count) % hits.count } }
            if searchingAll { ProgressView().controlSize(.mini).help("正在搜索整个会话") }
            if !findText.isEmpty {
                Text(hits.isEmpty ? (searchingAll ? "" : "无结果") : "\(min(hitIndex, hits.count - 1) + 1)/\(hits.count)")
                    .font(.system(size: 11)).foregroundStyle(.secondary).monospacedDigit()
            }
            Button { if !hits.isEmpty { hitIndex = (hitIndex - 1 + hits.count) % hits.count } } label: { Image(systemName: "chevron.up") }.accessibilityLabel("上一个匹配")
                .buttonStyle(ChromeIconStyle()).disabled(hits.isEmpty).help("上一个 (⏎)")
            Button { if !hits.isEmpty { hitIndex = (hitIndex + 1) % hits.count } } label: { Image(systemName: "chevron.down") }.accessibilityLabel("下一个匹配")
                .buttonStyle(ChromeIconStyle()).disabled(hits.isEmpty).help("下一个")
            Button { finding = false; findText = ""; allHits = nil } label: { Image(systemName: "xmark") }.accessibilityLabel("关闭查找")
                .buttonStyle(ChromeIconStyle()).help("关闭 (Esc)").keyboardShortcut(.cancelAction)
        }.font(.system(size: 13)).padding(.horizontal, 14).frame(height: 38)
            .background(DeskInk.shelf(scheme))
            .overlay(alignment: .bottom) { Divider().opacity(0.6) }
            .transition(.move(edge: .top).combined(with: .opacity))
    }

    // MARK: transcript

    private var transcript: some View {
        ScrollViewReader { scroll in
            ScrollView {
                // Non-lazy VStack for the 300-event page (~25-50 collapsed blocks): LazyVStack +
                // defaultScrollAnchor(.bottom) on macOS overestimates collapsed process rows' heights when
                // opened from ConversationCache, landing the viewport below the real content (blank black screen).
                VStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 10) {
                    if pageStart > 0 || before != nil {
                        HStack(spacing: 10) {
                            if pageStart > 0 {
                                Button { before = pageStart; Task { await loadHistory() } } label: {
                                    Label("加载更早的消息", systemImage: "arrow.up")
                                }
                            }
                            Text("第 \(pageStart + 1)–\(pageStart + events.count) 条，共 \(total) 条").foregroundStyle(.tertiary)
                            if before != nil {
                                Button { before = nil; Task { await loadHistory() } } label: { Label("回到最新", systemImage: "arrow.down") }
                            }
                        }.font(.system(size: 12)).buttonStyle(.borderless).frame(maxWidth: .infinity)
                    }
                    TranscriptView(events: events, start: pageStart, agent: session.agent, revision: revision,
                                   memo: planMemo,
                                   readingSize: CGFloat(readingSize),
                                   isRunning: owner?.running == true && before == nil,
                                   expandAll: ProcessInfo.processInfo.environment["ONECODE_TOUR_EXPAND"] != nil,
                                   highlight: finding && !hits.isEmpty ? hits[min(hitIndex, hits.count - 1)] : nil)
                        .equatable()
                        .font(.system(size: readingSize))
                    if before == nil {
                        // Sent messages show at once; the native record replaces them when it lands.
                        ForEach(pending, id: \.self) { text in
                            HStack(alignment: .bottom, spacing: 6) {
                                Spacer(minLength: 120)
                                ProgressView().controlSize(.mini).padding(.bottom, 8)
                                Text(verbatim: text).textSelection(.enabled)
                                    .padding(.vertical, 10).padding(.horizontal, 14)
                                    .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 16))
                                    .foregroundStyle(.secondary)
                            }.help("已送达原生服务，等待写入记录")
                        }
                    }
                    let streamingNow = before == nil && (liveStream.map { $0.active && (!$0.text.isEmpty || !$0.reasoning.isEmpty) } ?? false)
                    if streamingNow, let live = liveStream {
                        let lastWasUser = events.last(where: { !$0.isContextWrapper && $0.backgroundNotice == nil })?.kind == "user"
                        StreamingReplyView(agent: session.agent, delta: live, readingSize: CGFloat(readingSize),
                                           showByline: events.isEmpty || lastWasUser)
                    }
                    if owner?.running == true && before == nil && !streamingNow {
                        LiveStatusRow(agent: session.agent, events: events, start: pageStart).transition(.opacity)
                    }
                }.padding(.top, 28).padding(.bottom, 12)
                    .frame(minWidth: 0,
                           maxWidth: viewportWidth > 0
                               ? min(wideReading ? 1160 : MacChrome.readingWidth, max(200, viewportWidth - (viewportWidth < 480 ? 28 : 56)))
                               : (wideReading ? 1160 : MacChrome.readingWidth),
                           alignment: .leading)
                    .padding(.horizontal, viewportWidth > 0 && viewportWidth < 480 ? 14 : 28)
                    .frame(minWidth: 0, maxWidth: .infinity)
                    .environment(\.transcriptMainWidth, viewportWidth)

                // Anchor AFTER `.padding(.bottom)` so `scroll.scrollTo("bottom", anchor: .bottom)` lands at the
                // exact last pixel of the ScrollView with 0 pt extra scroll slack below the active status row.
                Color.clear.frame(height: 1).id("bottom")
                    .background {
                        GeometryReader { marker in
                            Color.clear.preference(key: BottomEdge.self, value: marker.frame(in: .named("transcript")).minY)
                        }
                    }
                }
            }
            .overlayScrollbars()
            .defaultScrollAnchor(.bottom)
            .coordinateSpace(name: "transcript")
            .clipped()
            // Lines scrolling under the header fade out instead of being cut mid-glyph.
            .overlay(alignment: .top) {
                LinearGradient(colors: [Theme.canvas(scheme), Theme.canvas(scheme).opacity(0)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 16).allowsHitTesting(false)
            }
            .background {
                GeometryReader { box in
                    Color.clear
                        .onAppear { viewport = box.size.height; viewportWidth = box.size.width }
                        .onChange(of: box.size) { _, s in viewport = s.height; viewportWidth = s.width }
                }
            }
            .onPreferenceChange(BottomEdge.self) { edge in
                // The end marker is lazily created: when it is gone we are far from the bottom.
                // Two thresholds, so a small reflow can never flip the state back and forth: each flip
                // changes the scroll anchor and moves the content, which used to flip it again (a hang).
                let near = following ? edge < viewport + 180 : edge < viewport + 40
                if near != following {
                    following = near
                    seenCount = near ? nil : events.count
                }
            }
            .overlay {
                if loading && events.isEmpty { ProgressView().controlSize(.small) }
                else if events.isEmpty { emptyState }
            }
            // Anchored in the bottom-right gutter above the composer + 56 pt scroll bottom buffer so it never covers text (Item 7).
            .overlay(alignment: .bottomTrailing) {
                if !following && before == nil && !events.isEmpty {
                    let fresh = seenCount.map { events.count > $0 } ?? false
                    Button { withAnimation(Theme.spring) { scroll.scrollTo("bottom", anchor: .bottom) } } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.down").font(.system(size: 11, weight: .semibold))
                            Text(fresh ? "新消息" : "回到底部").font(.system(size: 12, weight: .medium))
                        }
                        .foregroundStyle(fresh ? Theme.accent(scheme) : Theme.text2(scheme))
                        .padding(.horizontal, 12).frame(height: 28)
                        .background(.regularMaterial, in: Capsule(style: .circular))
                        .overlay { Capsule(style: .circular).strokeBorder(fresh ? Theme.accent(scheme).opacity(0.35) : Theme.border(scheme), lineWidth: 0.8) }
                        .shadow(color: Theme.Shadow.float(scheme).color, radius: 12, y: 4)
                    }.buttonStyle(.plain).padding(.trailing, 24).padding(.bottom, 10).help("回到底部").accessibilityLabel(fresh ? "有新消息，回到底部" : "回到底部")
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .oneCodeTour)) { note in
                // Stress-test commands: the same scrolls as the back-to-bottom button and reading upward.
                switch note.userInfo?["command"] as? String {
                case "toBottom": withAnimation(Theme.spring) { scroll.scrollTo("bottom", anchor: .bottom) }
                case "toTop": if let first = ActivityBlock.timeline(events, start: pageStart).first {
                    withAnimation(Theme.spring) { scroll.scrollTo("block-\(first.id)", anchor: .top) } }
                case "toMiddle": let blocks = ActivityBlock.timeline(events, start: pageStart)
                    if !blocks.isEmpty { withAnimation(Theme.spring) { scroll.scrollTo("block-\(blocks[blocks.count / 2].id)", anchor: .center) } }
                default: break
                }
            }
            .onChange(of: inspector) { _, _ in
                // The column width changes, so rows reflow; stay on the latest message.
                guard following && before == nil else { return }
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 220_000_000)
                    scroll.scrollTo("bottom", anchor: .bottom)
                }
            }
            .onChange(of: hitIndex) { _, _ in jump(scroll) }
            .onChange(of: hits.count) { old, new in if old == 0 && new > 0 { hitIndex = new - 1; jump(scroll) } }
            .onChange(of: findText) { _, _ in hitIndex = max(0, hits.count - 1); jump(scroll) }
            .onChange(of: scrollRequest) { _, _ in
                Task { @MainActor in
                    scroll.scrollTo("bottom", anchor: .bottom)
                    try? await Task.sleep(nanoseconds: 80_000_000)
                    scroll.scrollTo("bottom", anchor: .bottom)
                }
            }
            .task(id: finding ? findText : "") { await searchWholeConversation() }
            .onChange(of: jumpToken) { _, _ in
                guard let target = pendingJump else { return }
                pendingJump = nil
                if SnapshotTour.requested {
                    print("tour jumped to", target, "page", pageStart, "..<", pageStart + events.count, "contains", target >= pageStart && target < pageStart + events.count)
                }
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 150_000_000)
                    withAnimation(.easeOut(duration: 0.2)) { scroll.scrollTo("block-\(target)", anchor: .center) }
                }
            }
            .onChange(of: revision) { _, _ in
                if pendingJump != nil { return }
                if before == nil && (following || revision == 1) {
                    withAnimation(.easeOut(duration: 0.15)) { scroll.scrollTo("bottom", anchor: .bottom) }
                }
            }
            .onAppear {
                guard !events.isEmpty else { return }
                Task { @MainActor in
                    scroll.scrollTo("bottom", anchor: .bottom)
                    try? await Task.sleep(nanoseconds: 60_000_000)
                    scroll.scrollTo("bottom", anchor: .bottom)
                }
            }
        }
    }

    @ViewBuilder private var emptyState: some View {
        VStack(spacing: 10) {
            AgentMark(agent: session.agent, size: 44)
            if !trouble.isEmpty {
                Text("无法读取会话").font(.system(size: 18, weight: .semibold))
                Text(trouble).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    .frame(maxWidth: 420).textSelection(.enabled)
                Button("重试") { Task { await loadHistory() } }.controlSize(.large)
            } else {
                Text(session.canControl && owner?.connected == true ? "开始对话" : "暂无消息")
                    .font(.system(size: 20, weight: .semibold))
                Text([session.agent, session.machine, session.folder].joined(separator: " · "))
                    .font(.callout).foregroundStyle(.secondary)
            }
        }.padding()
    }

    // MARK: composer

    private var canWrite: Bool {
        guard let owner else { return false }
        return owner.connected || owner.canQueue == true && session.archived != true && session.subagent != true
    }
    private var operation: String {
        guard let owner else { return "send" }
        return !owner.connected ? "queue" : owner.running ? "steer" : "send"
    }
    private var canSend: Bool {
        guard let owner, !sending else { return false }
        // CLI-backed agents take one turn at a time: wait for the running one (or stop it).
        if owner.running && !session.canSteer { return false }
        let hasText = hasDraftText
        if operation == "steer" && session.agent == "Codex" && owner.turn == nil { return false }
        return hasText || (owner.connected && !images.isEmpty)
    }

    private func setDraftProgrammatically(_ text: String) {
        draftBox.setProgrammatically(text)
        draftVersion = draftBox.version
        let nonEmpty = draftBox.hasNonEmptyText
        if hasDraftText != nonEmpty { hasDraftText = nonEmpty }
        Drafts.save(text, for: session.key)
    }

    @ViewBuilder private var composer: some View {
        VStack(spacing: 6) {
            if !todos.isEmpty && before == nil {
                TaskDockCard(tasks: todos, isRunning: owner?.running == true)
                    .frame(maxWidth: MacChrome.readingWidth)
            }
            let queued = (owner?.queued?.isEmpty == false ? owner?.queued : nil) ?? previewQueued
            if !queued.isEmpty, before == nil {
                QueuedMessagesDock(
                    items: queued,
                    running: owner?.running == true || !previewQueued.isEmpty,
                    onEdit: { item, newText in Task { await mutateQueue(item, action: "edit", text: newText) } },
                    onRemove: { item in Task { await mutateQueue(item, action: "remove") } },
                    onSteer: { item in Task { await mutateQueue(item, action: "steer") } }
                )
                .frame(maxWidth: MacChrome.readingWidth)
            }
            if session.canControl {
                if canWrite { composerCard } else { readOnlyBar(connectionStatus, symbol: owner == nil && ownerError.isEmpty ? "ellipsis" : "bolt.horizontal.circle") }
            } else {
                readOnlyBar("\(session.agent) 的已有会话只能查看", symbol: "eye")
            }
            ConversationStatusBar(metrics: metrics, loading: loading, agent: session.agent)
                .frame(maxWidth: MacChrome.readingWidth)
        }.padding(.horizontal, 28).padding(.top, 4).padding(.bottom, 8).frame(maxWidth: .infinity)
    }

    private func readOnlyBar(_ text: String, symbol: String, actionTitle: String? = nil, action: (() -> Void)? = nil) -> some View {
        HStack(spacing: 8) {
            Image(systemName: symbol).foregroundStyle(.secondary)
            Text(text).foregroundStyle(.secondary).lineLimit(2)
            Spacer(minLength: 8)
            if let actionTitle, let action {
                Button(action: action) {
                    HStack(spacing: 4) {
                        Text(actionTitle)
                        Image(systemName: "arrow.up.forward").font(.system(size: 10, weight: .semibold))
                    }
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.accent(scheme))
                    .padding(.horizontal, 10).frame(height: 26)
                    .background(Theme.accentSoft(scheme), in: Capsule(style: .circular))
                }.buttonStyle(.plain)
            }
        }.font(.system(size: 12.5)).padding(.horizontal, 14).frame(minHeight: 42)
            .frame(maxWidth: MacChrome.readingWidth)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
    }

    private var composerCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            // While running, steering hint lives in the placeholder instead of a separate banner (Item 19).
            if operation == "queue" || feedback != nil {
                HStack(spacing: 6) {
                    if let feedback {
                        Image(systemName: feedback.error ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                            .foregroundStyle(feedback.error ? Color.orange : Color.green)
                        Text(feedback.text).foregroundStyle(.secondary).lineLimit(2).textSelection(.enabled)
                        Spacer(minLength: 4)
                        Button { self.feedback = nil } label: { Image(systemName: "xmark") }.accessibilityLabel("关闭提示").buttonStyle(.plain).foregroundStyle(.tertiary)
                    } else {
                        Image(systemName: "tray.and.arrow.down").foregroundStyle(.secondary)
                        Text("原生服务未连接 · 消息会加入 Codex 原生队列").foregroundStyle(.secondary)
                    }
                }.font(.system(size: 11.5)).padding(.horizontal, 2)
            }
            if !images.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(images) { image in DraftThumbnail(image: image) { images.removeAll { $0.id == image.id } } }
                    }
                }
            }
            if previewingDraft {
                ScrollView(.vertical) {
                    if draftBox.hasNonEmptyText {
                        MarkdownView(text: draftBox.text)
                            .font(.system(size: readingSize))
                            .environment(\.readingSize, CGFloat(readingSize))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 2)
                    } else {
                        Text("暂无内容可预览").font(.system(size: 12.5)).foregroundStyle(.tertiary)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4)
                    }
                }
                .frame(minHeight: 36, maxHeight: 240)
            } else {
                ComposerEditor(controller: draftBox, version: draftVersion, placeholder: placeholder, height: $editorHeight, fontSize: CGFloat(readingSize), focus: focusToken, focused: $composerFocused,
                               onTextChanged: { text in
                                   let nonEmpty = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                   if hasDraftText != nonEmpty { hasDraftText = nonEmpty }
                                   Drafts.save(text, for: session.key)
                               },
                               onTogglePreview: { withAnimation(Theme.quick) { previewingDraft.toggle() } },
                               onSubmit: { if canSend { Task { await send(operation, turn: operation == "steer" ? owner?.turn : nil) } } },
                               onPasteImage: { image in addPasted(image) },
                               onPasteImageData: { data, name in addPastedData(data, name: name) },
                               onPasteImageFiles: { urls in addPastedFiles(urls) })
                    .frame(height: editorHeight)
            }
            HStack(spacing: 6) {
                // CLI-backed agents continue with text only and keep their own model settings.
                if owner?.connected == true && session.canSteer {
                    Button { chooseImages() } label: { Image(systemName: "plus") }.accessibilityLabel("添加图片")
                        .buttonStyle(ChromeIconStyle()).help("添加图片（也可直接粘贴或拖入）").disabled(sending)
                    modelButton
                    effortButton
                }
                markdownMenu
                if hasDraftText || previewingDraft {
                    Button { withAnimation(Theme.quick) { previewingDraft.toggle() } } label: {
                        HStack(spacing: 3) {
                            Image(systemName: previewingDraft ? "pencil" : "eye").font(.system(size: 10.5))
                            Text(previewingDraft ? "编辑" : "预览").font(.system(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(previewingDraft ? Theme.accent(scheme) : Theme.text2(scheme))
                        .padding(.horizontal, 7).frame(height: 24)
                        .background(previewingDraft ? Theme.accentSoft(scheme) : .clear, in: RoundedRectangle(cornerRadius: 6))
                    }.buttonStyle(.plain).help(previewingDraft ? "返回 Markdown 编辑（⇧⌘P）" : "预览渲染后的 Markdown（⇧⌘P）")
                }
                Spacer(minLength: 4)
                if owner?.running == true && owner?.connected == true {
                    Button { Task { await interrupt() } } label: {
                        if stopping { ProgressView().controlSize(.small) }
                        else { Image(systemName: "stop.fill").font(.system(size: 10)) }
                    }.buttonStyle(StopStyle(primary: !canSend)).help("停止当前轮（⌘.）").accessibilityLabel("停止当前轮")
                        .keyboardShortcut(".", modifiers: .command).disabled(stopping)
                }
                if owner?.running == true && session.agent == "DeepSeek Harness" {
                    Button { Task { await send("send") } } label: {
                        Text("排到下一轮").font(.system(size: 12)).foregroundStyle(canSend ? Theme.text2(scheme) : Theme.text3(scheme))
                    }.buttonStyle(.plain).disabled(!canSend).help("不打断当前轮，在它结束后发送")
                }
                let label = operation == "queue" ? "加入队列" : operation == "steer" ? "引导当前轮" : "发送"
                if !(owner?.running == true && owner?.connected == true && !canSend) {
                Button { Task { await send(operation, turn: operation == "steer" ? owner?.turn : nil) } } label: {
                    if sending { ProgressView().controlSize(.small).tint(.white) }
                    else { Image(systemName: operation == "steer" ? "arrow.turn.down.right" : "arrow.up") }
                }.buttonStyle(SendCircleStyle(active: canSend))
                    .accessibilityLabel(label).help(label + "（⏎）").disabled(!canSend)
                }
            }
        }.padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 9)
            .frame(maxWidth: MacChrome.readingWidth, alignment: .leading)
            .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(dropping || composerFocused ? Theme.accent(scheme).opacity(dropping ? 1 : (scheme == .dark ? 0.55 : 0.45)) : Theme.border(scheme),
                                  lineWidth: dropping ? 2 : 1)
                    .allowsHitTesting(false)
            }
            // Focus glow: 4 px soft accent ring outside the border (Item 19).
            .overlay {
                RoundedRectangle(cornerRadius: 19, style: .continuous)
                    .stroke(Theme.accentSoft(scheme), lineWidth: 4)
                    .padding(-2)
                    .opacity(composerFocused ? 1 : 0)
                    .allowsHitTesting(false)
            }
            .shadow(color: Theme.Shadow.float(scheme).color, radius: Theme.Shadow.float(scheme).radius, y: Theme.Shadow.float(scheme).y)
            .animation(Theme.quick, value: composerFocused)
            .onDrop(of: [.image, .fileURL], isTargeted: $dropping) { providers in accept(providers) }
            .onTapGesture { focusToken += 1 }
    }

    private var markdownMenu: some View {
        Menu {
            Button("加粗（⌘B）") { previewingDraft = false; draftBox.applyFormat(.bold) }
            Button("斜体（⌘I）") { previewingDraft = false; draftBox.applyFormat(.italic) }
            Button("行内代码（⌘E）") { previewingDraft = false; draftBox.applyFormat(.code) }
            Button("代码块（⇧⌘C）") { previewingDraft = false; draftBox.applyFormat(.codeBlock) }
            Button("链接（⌘K）") { previewingDraft = false; draftBox.applyFormat(.link) }
            Divider()
            Button("无序列表") { previewingDraft = false; draftBox.applyFormat(.bullet) }
            Button("引用块") { previewingDraft = false; draftBox.applyFormat(.quote) }
            Button("插入表格") { previewingDraft = false; draftBox.applyFormat(.table) }
            Divider()
            Button(previewingDraft ? "返回编辑（⇧⌘P）" : "预览 Markdown（⇧⌘P）") {
                withAnimation(Theme.quick) { previewingDraft.toggle() }
            }
        } label: {
            Text("M↓").font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(Theme.text2(scheme))
                .padding(.horizontal, 6).frame(height: 24)
                .background(Theme.subtle(scheme).opacity(0.6), in: RoundedRectangle(cornerRadius: 6))
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .help("Markdown 格式（支持 ⌘B/⌘I/⌘E/⇧⌘C/⌘K 与 ⇧↩ 自动续写列表）")
        .disabled(sending)
    }

    private var placeholder: String {
        if owner?.running == true && !session.canSteer { return "\(session.agent) 正在回复，结束后可以继续发送" }
        switch operation {
        case "steer": return "补充或纠正当前轮（发送将引导当前轮）"
        case "queue": return "写下要排队的消息…"
        default: return "给 \(session.agent) 发消息"
        }
    }

    private var modelButton: some View {
        Button { settingsOpen = true } label: {
            HStack(spacing: 5) {
                let tier = options.serviceTier ?? nativeInfo?.serviceTier
                if let tier, tier != "__standard", tier != "default" {
                    Image(systemName: "bolt.fill").foregroundStyle(.orange).help(TurnSettings.tierName(tier))
                }
                let choice = nativeInfo.flatMap { options.selected(in: $0) }
                Text(choice?.label ?? options.model ?? nativeInfo?.model ?? "模型").lineLimit(1).foregroundStyle(Theme.text1(scheme))
                if options.model != nil || options.serviceTier != nil { Circle().fill(Theme.accent(scheme)).frame(width: 5, height: 5).help("已调整下一轮模型") }
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
            }.font(.system(size: 12)).padding(.horizontal, 9).frame(height: 28)
                .background(Theme.subtle(scheme).opacity(settingsOpen ? 1.5 : 1), in: Capsule(style: .circular))
                .contentShape(Capsule(style: .circular))
        }.buttonStyle(.plain).help(owner?.running == true ? "当前轮结束后可调整" : "选择下一轮的模型与速度")
            .disabled(owner?.running == true || sending)
            .popover(isPresented: $settingsOpen, arrowEdge: .top) {
                Group {
                    if let nativeInfo { TurnSettings(info: nativeInfo, host: session.host, options: $options) }
                    else if !infoIssue.isEmpty { Text(infoIssue).padding().frame(width: 280) }
                    else { ProgressView("读取原生模型目录").padding().frame(width: 280) }
                }.task { await loadInfo() }
            }
    }

    /// Separate reasoning-effort pill styled identically to `modelButton` (no blue Menu link tint, Item 11).
    @ViewBuilder private var effortButton: some View {
        if let info = nativeInfo, let choice = options.selected(in: info), !choice.efforts.isEmpty {
            let current = options.effectiveEffort(info, choice)
            Button { effortOpen.toggle() } label: {
                HStack(spacing: 5) {
                    Image(systemName: "gauge.with.dots.needle.67percent").font(.system(size: 10.5)).foregroundStyle(Theme.text3(scheme))
                    Text(current.map(TurnOptions.name) ?? "默认").lineLimit(1).foregroundStyle(Theme.text1(scheme))
                    if options.effort != nil { Circle().fill(Theme.accent(scheme)).frame(width: 5, height: 5) }
                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                }.font(.system(size: 12)).padding(.horizontal, 9).frame(height: 28)
                    .background(Theme.subtle(scheme).opacity(effortOpen ? 1.5 : 1), in: Capsule(style: .circular))
                    .contentShape(Capsule(style: .circular))
            }
            .buttonStyle(.plain)
            .help(owner?.running == true ? "当前轮结束后可调整" : "下一轮的推理强度")
            .disabled(owner?.running == true || sending)
            .popover(isPresented: $effortOpen, arrowEdge: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("推理强度").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                        .padding(.horizontal, 10).padding(.top, 8).padding(.bottom, 4)
                    ForEach(choice.efforts, id: \.self) { level in
                        let active = level == current
                        Button {
                            options.model = choice.model; options.provider = choice.provider; options.effort = level
                            effortOpen = false
                        } label: {
                            HStack(spacing: 8) {
                                Text(TurnOptions.name(level) + (level == choice.defaultEffort ? "（默认）" : ""))
                                    .foregroundStyle(active ? Theme.accent(scheme) : Theme.text1(scheme))
                                Spacer(minLength: 16)
                                if active { Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.accent(scheme)) }
                            }.font(.system(size: 12.5)).padding(.horizontal, 10).frame(height: 28).contentShape(Rectangle())
                        }.buttonStyle(SidebarRowStyle())
                    }
                    if options.effort != nil {
                        Divider().padding(.vertical, 4)
                        Button {
                            options.effort = nil; effortOpen = false
                        } label: {
                            Text("恢复原生强度").font(.system(size: 12)).foregroundStyle(Theme.text2(scheme))
                                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 10).frame(height: 26).contentShape(Rectangle())
                        }.buttonStyle(SidebarRowStyle())
                    }
                }.padding(.bottom, 6).padding(.horizontal, 4).frame(width: 172)
            }
        }
    }

    // MARK: data

    private var transcriptMarkdown: String {
        events.filter { ["user", "assistant"].contains($0.kind) && !$0.isActivity }.map { event in
            (event.kind == "user" ? "**用户**" : "**" + session.agent + "**") + "\n\n" + (event.kind == "user" ? event.displayText : event.text)
        }.joined(separator: "\n\n---\n\n")
    }
    private var connectionStatus: String {
        if !session.canControl { return "仅查看历史" }
        if !ownerError.isEmpty { return ownerError }
        if let owner, owner.connected { return owner.running ? "正在回复" : "已连接" }
        return owner?.detail ?? "正在检查实时连接…"
    }
    func refresh(waitForChange: Bool = false) async {
        async let history: Void = loadHistory(waitForChange: waitForChange)
        if session.canControl {
            do {
                let value: Owner = try await Worker.call(args + ["status", session.agent, session.id])
                owner = value; ownerError = ""
                RunWatcher.shared.observe(session, running: value.running,
                                          lastReply: events.last { $0.kind == "assistant" && !$0.isActivity }?.text)
                ConversationCache.shared.store(session.key, owner: value)
            } catch {
                // Keep composerCard stably mounted if already connected so transient status hiccups never interrupt typing.
                if owner?.connected != true { owner = nil }
                ownerError = error.localizedDescription
            }
        }
        await history
    }
    private func refreshStatus() async {
        guard session.canControl else { return }
        do {
            let value: Owner = try await Worker.call(args + ["status", session.agent, session.id])
            guard !Task.isCancelled else { return }
            owner = value; ownerError = ""
            if !value.running { liveStream = nil }
            RunWatcher.shared.observe(session, running: value.running,
                                      lastReply: events.last { $0.kind == "assistant" && !$0.isActivity }?.text)
            ConversationCache.shared.store(session.key, owner: value)
        } catch {
            if !Task.isCancelled {
                if owner?.connected != true { owner = nil }
                ownerError = error.localizedDescription
            }
        }
    }

    private func applyHistory(_ h: History, cursor: Int?) {
        let unchanged = sourceRevision != nil && sourceRevision == h.revision && !events.isEmpty && pageStart == h.start
        sourceRevision = h.revision
        if cursor == nil { ConversationCache.shared.store(session.key, history: h) }
        pageStart = h.start
        if !unchanged && events != h.items {
            // Decide before the new rows change the layout, which would make us look scrolled up.
            let stick = following && cursor == nil
            // Update without animating the whole VStack so background pushes never bounce layout or interrupt typing.
            events = h.items
            revision += 1
            // If the final assistant text just landed durably, drop any duplicate live preview buffer.
            if let live = liveStream, !live.text.isEmpty,
               let lastAsst = h.items.last(where: { $0.kind == "assistant" && !$0.isActivity }),
               lastAsst.text.hasPrefix(String(live.text.prefix(40))) {
                liveStream = nil
            }
            if stick { scrollRequest += 1 }
        }
        if !pending.isEmpty {
            let recorded = Set(h.items.filter { $0.kind == "user" }.suffix(6).map { $0.displayText.trimmingCharacters(in: .whitespacesAndNewlines) })
            pending.removeAll { recorded.contains($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
        }
        total = h.total; usage = h.usage; metrics = h.metrics; goal = h.goal; quota = h.quota; trouble = ""
        if cursor == nil {
            let nextTodos = h.todos ?? []
            if nextTodos != todos { todos = nextTodos }
        }
        loading = false
    }

    func loadHistory(waitForChange: Bool = false) async {
        historyRequest += 1
        let request = historyRequest
        defer { if request == historyRequest { loading = false } }
        do {
            let cursor = before
            let paging = cursor.map { ["--before", String($0)] } ?? []
            let watch = waitForChange && cursor == nil ? (sourceRevision.map { ["--after", $0] } ?? []) : []
            let h: History = try await Worker.call(args + ["history", session.agent, session.id] + paging + watch)
            guard request == historyRequest, cursor == before, !Task.isCancelled else { return }
            applyHistory(h, cursor: cursor)
        } catch { if request == historyRequest && !Task.isCancelled { trouble = error.localizedDescription } }
    }
    private func loadInfo() async {
        do {
            let value: NativeInfo = try await Worker.call(args + ["info", session.agent, session.id])
            if !Task.isCancelled { nativeInfo = value; infoIssue = ""; ConversationCache.shared.store(session.key, info: value) }
        } catch { if !Task.isCancelled { infoIssue = error.localizedDescription } }
    }
    private func add(_ more: [DraftImage]) {
        let next = images + more
        guard next.count <= 4, next.reduce(0, { $0 + $1.data.count }) <= 8 * 1024 * 1024 else {
            feedback = Feedback(text: "最多四张图片，合计不超过 6 MiB", error: true); return
        }
        images = next
    }
    private func chooseImages() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.png, .jpeg, .gif, .webP]; panel.allowsMultipleSelection = true
        guard panel.runModal() == .OK else { return }
        do { add(try panel.urls.map(DraftImage.read)) } catch { feedback = Feedback(text: error.localizedDescription, error: true) }
    }
    private func addPasted(_ image: NSImage) {
        if let draft = DraftImage.png(image, name: "粘贴的图片.png") { add([draft]) }
        else { feedback = Feedback(text: "无法读取剪贴板中的图片", error: true) }
    }
    private func addPastedData(_ data: Data, name: String) {
        if let draft = DraftImage.fromData(data, name: name) { add([draft]) }
        else { feedback = Feedback(text: "剪贴板图片过大或格式不受支持", error: true) }
    }
    private func addPastedFiles(_ urls: [URL]) {
        do { add(try urls.map(DraftImage.read)) }
        catch { feedback = Feedback(text: error.localizedDescription, error: true) }
    }
    private func accept(_ providers: [NSItemProvider]) -> Bool {
        guard canWrite else { return false }
        var handled = false
        for provider in providers {
            if provider.canLoadObject(ofClass: URL.self) {
                handled = true
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    Task { @MainActor in
                        do { add([try DraftImage.read(url)]) } catch { feedback = Feedback(text: error.localizedDescription, error: true) }
                    }
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.png.identifier) {
                handled = true
                provider.loadDataRepresentation(forTypeIdentifier: UTType.png.identifier) { data, _ in
                    guard let data else { return }
                    Task { @MainActor in addPastedData(data, name: "粘贴的图片.png") }
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.tiff.identifier) {
                handled = true
                provider.loadDataRepresentation(forTypeIdentifier: UTType.tiff.identifier) { data, _ in
                    guard let data else { return }
                    Task { @MainActor in addPastedData(data, name: "粘贴的图片.png") }
                }
            } else if provider.canLoadObject(ofClass: NSImage.self) {
                handled = true
                _ = provider.loadObject(ofClass: NSImage.self) { image, _ in
                    guard let image = image as? NSImage else { return }
                    Task { @MainActor in addPasted(image) }
                }
            }
        }
        return handled
    }
    private func mutateQueue(_ item: QueuedMessage, action: String, text: String = "") async {
        do {
            let _: Receipt = try await Worker.call(args + ["updateQueue", session.agent, session.id, item.id, action], input: text)
            feedback = Feedback(text: action == "remove" ? "已删除排队消息" : action == "steer" ? "已转为引导当前轮" : "已更新排队消息", error: false)
            await refreshStatus()
            if action == "steer" { await loadHistory() }
        } catch {
            feedback = Feedback(text: error.localizedDescription, error: true)
        }
    }

    func interrupt() async {
        guard !stopping else { return }
        stopping = true; defer { stopping = false }
        do {
            let turn = owner?.turn.map { ["--turn-id", $0] } ?? []
            let _: Receipt = try await Worker.call(args + ["interrupt", session.agent, session.id] + turn)
            feedback = Feedback(text: "已请求停止当前轮", error: false)
            await refresh()
        } catch { feedback = Feedback(text: error.localizedDescription, error: true) }
    }

    private func handleLink(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: "<> \t\n"))
        guard !trimmed.isEmpty else { return }
        // 1. Web / mailto links (including www.* and non-ASCII URLs).
        if let web = SelectableMarkdown.Coordinator.webURL(trimmed) {
            NSWorkspace.shared.open(web)
            return
        }
        // 2. Local or remote file / code / image path → open in right split sidebar (never a modal popup).
        let parsed = FilePreviewTarget.parse(trimmed)
        openFile?(parsed)
    }

    private func send(_ op: String, turn: String? = nil) async {
        guard !sending else { return }
        let text = draftBox.text
        sending = true; defer { sending = false }
        do {
            let target = turn.map { ["--turn-id", $0] } ?? []
            let structured = op != "queue"
            guard structured || images.isEmpty && options == TurnOptions() else { throw ClientError.message("队列仅接收文本") }
            let opts = op == "send" && options != TurnOptions() && owner?.running != true ? options : nil
            let input = structured ? String(decoding: try JSONEncoder().encode(TurnInput(text: text, images: images, options: opts)), as: UTF8.self) : text
            let r: Receipt = try await Worker.call(args + [op, session.agent, session.id] + target + (structured ? ["--structured"] : []), input: input)
            if r.accepted {
                images.removeAll()
                if opts != nil { options = TurnOptions(); await loadInfo() }
                if draftBox.text == text { setDraftProgrammatically("") }
                previewingDraft = false
                let queuedToNextTurn = op == "send" && session.agent == "DeepSeek Harness" && owner?.running == true
                feedback = op == "send" ? nil : Feedback(text: op == "queue" ? "已加入 Codex 原生队列" : "已送达当前轮", error: false)
                following = true
                if queuedToNextTurn {
                    await refreshStatus()
                } else if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    pending.append(text)
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 120_000_000_000)
                        pending.removeAll { $0 == text }
                    }
                }
                scrollRequest += 1
            } else { feedback = Feedback(text: "原生服务没有确认这条消息，请先核对记录再决定是否重发", error: true) }
        } catch { feedback = Feedback(text: error.localizedDescription + "。请先核对聊天记录，再决定是否重发。", error: true) }
    }
}

/// Renders live token-by-token streaming reasoning and assistant text arriving from DSH / Codex WebSockets,
/// isolated from the historic transcript VStack so live Markdown blocks (headings, tables, code fences, rules)
/// render cleanly without re-layouting earlier turns.
private struct StreamingReplyView: View {
    let agent: String
    let delta: LiveDelta
    let readingSize: CGFloat
    var showByline: Bool = true
    @Environment(\.colorScheme) private var scheme

    /// Closes incomplete trailing Markdown tokens (open code fence, unclosed inline backtick or `**`)
    /// so in-flight streaming tables, code blocks and bold text render cleanly instead of flashing raw syntax.
    static func stabilizeMarkdown(_ raw: String) -> String {
        var text = raw
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        var inFence = false
        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                inFence.toggle()
            }
        }
        if inFence {
            return text + "\n```"
        }
        // Outside fenced code: check the trailing incomplete line for unclosed inline backtick or `**`.
        if let last = lines.last {
            let s = String(last)
            let backticks = s.filter { $0 == "`" }.count
            if backticks % 2 == 1 {
                text += "`"
            } else {
                // Count `**` occurrences outside code spans.
                let withoutCode = s.components(separatedBy: "`").enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined()
                let boldCount = withoutCode.components(separatedBy: "**").count - 1
                if boldCount % 2 == 1 {
                    text += "**"
                }
            }
        }
        return text
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if showByline || (delta.text.isEmpty && !delta.reasoning.isEmpty) {
                HStack(spacing: 7) {
                    if showByline {
                        AgentMark(agent: agent, size: 16)
                        Text(agent).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text1(scheme))
                    }
                    AccentSpinner(size: 10, lineWidth: 1.5)
                    if delta.text.isEmpty && !delta.reasoning.isEmpty {
                        Text("执行中…").font(.system(size: 12)).foregroundStyle(Theme.text3(scheme))
                    }
                }
            }
            if !delta.reasoning.isEmpty && delta.text.isEmpty {
                let tail = String(delta.reasoning.suffix(380)).trimmingCharacters(in: .whitespacesAndNewlines)
                Text(Markdown.inline(Self.stabilizeMarkdown(tail)))
                    .font(.system(size: max(12, readingSize - 1)))
                    .foregroundStyle(Theme.text2(scheme))
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 10)
                    .overlay(alignment: .leading) {
                        Capsule(style: .circular).fill(Theme.accent(scheme).opacity(0.45)).frame(width: 2)
                    }
            }
            if !delta.text.isEmpty {
                MarkdownView(text: Self.stabilizeMarkdown(delta.text))
                    .font(.system(size: readingSize))
                    .environment(\.readingSize, readingSize)
                if !showByline {
                    HStack(spacing: 6) {
                        AccentSpinner(size: 9.5, lineWidth: 1.4)
                        Text("输出中…").font(.system(size: 11.5)).foregroundStyle(Theme.text3(scheme))
                    }.padding(.top, 2)
                }
            }
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Live running status line below the transcript (Item 9): shows the current step, count and elapsed time.
private struct LiveStatusRow: View {
    let agent: String
    let events: [Event]
    let start: Int
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let live = ActivityStep.liveStatus(events: events, start: start)
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let elapsed: String? = live.startedAt.flatMap { t in
                let ms = Int(context.date.timeIntervalSince1970 * 1000 - t)
                return ms >= 1000 ? ActivityStep.compactDuration(ms) : nil
            }
            HStack(spacing: 8) {
                AccentSpinner(size: 12, lineWidth: 1.7)
                Text(verbatim: live.label)
                    .font(.system(size: 12.5, weight: .medium)).foregroundStyle(Theme.text1(scheme)).lineLimit(1).truncationMode(.tail)
                if live.stepCount > 0 {
                    Text("· 第 \(live.stepCount) 步").font(.system(size: 12)).foregroundStyle(Theme.text3(scheme)).monospacedDigit()
                }
                if let elapsed {
                    Text("· \(elapsed)").font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.text3(scheme)).monospacedDigit()
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.7))
        }
    }
}

private struct DraftThumbnail: View {
    let image: DraftImage
    let remove: () -> Void
    @Environment(\.colorScheme) private var scheme
    @State private var zoomed = false

    private var decodedImage: NSImage? {
        Data(base64Encoded: image.data).flatMap(NSImage.init(data:))
    }

    var body: some View {
        let ns = decodedImage
        ZStack(alignment: .topTrailing) {
            Button { if ns != nil { zoomed = true } } label: {
                Group {
                    if let ns {
                        Image(nsImage: ns).resizable().scaledToFill()
                    } else { Image(systemName: "photo").foregroundStyle(.secondary) }
                }
                .frame(width: 60, height: 60)
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay { RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 1) }
            }
            .buttonStyle(.plain)
            .help("点按放大查看 \(image.name)")
            .accessibilityLabel("预览待发送图片 \(image.name)")

            Button(action: remove) {
                Image(systemName: "xmark.circle.fill").font(.system(size: 15)).symbolRenderingMode(.palette)
                    .foregroundStyle(.white, .black.opacity(0.68))
            }.buttonStyle(.plain).offset(x: 5, y: -5).help("移除 " + image.name)
        }
        .padding(.top, 5).padding(.trailing, 5)
        .sheet(isPresented: $zoomed) {
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Text(verbatim: image.name).font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
                    if let rep = ns?.representations.first, rep.pixelsWide > 0 {
                        Text("\(rep.pixelsWide) × \(rep.pixelsHigh)").font(.system(size: 11.5)).foregroundStyle(.secondary).monospacedDigit()
                    }
                    Spacer()
                    Button("移除", role: .destructive) { zoomed = false; remove() }.controlSize(.small)
                    Button("关闭") { zoomed = false }.keyboardShortcut(.cancelAction).controlSize(.small)
                }.padding(.horizontal, 16).padding(.vertical, 10)
                Divider()
                ScrollView([.horizontal, .vertical]) {
                    if let ns {
                        Image(nsImage: ns).resizable().scaledToFit()
                            .frame(maxWidth: 960, maxHeight: 680)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.border(scheme), lineWidth: 1) }
                            .padding(20)
                    }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }.frame(minWidth: 640, idealWidth: 900, maxWidth: 1040, minHeight: 460, idealHeight: 660, maxHeight: 780)
        }
    }
}

private struct TopEdge: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

private struct BottomEdge: PreferenceKey {
    static let defaultValue: CGFloat = .greatestFiniteMagnitude
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = min(value, nextValue()) }
}

/// Keeps the bottom in place while content grows (images, reflow), on systems that support it.
private struct FollowSizeChanges: ViewModifier {
    let active: Bool
    func body(content: Content) -> some View {
        if #available(macOS 15.0, *) {
            content.defaultScrollAnchor(active ? .bottom : nil, for: .sizeChanges)
        } else { content }
    }
}

/// Square stop control shown next to send while a turn runs.
/// Stop is the main action while a reply runs and nothing is typed: solid then, outlined otherwise.
private struct StopStyle: ButtonStyle {
    var primary = true
    @Environment(\.colorScheme) private var scheme
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(primary ? (scheme == .dark ? Color(red: 0.06, green: 0.08, blue: 0.14) : .white) : Theme.text1(scheme))
            .frame(width: 30, height: 30)
            .background {
                if primary { Circle().fill(Theme.accent(scheme)) }
                else { Circle().strokeBorder(Theme.borderStrong(scheme), lineWidth: 1) }
            }
            .contentShape(Circle()).scaleEffect(configuration.isPressed ? 0.88 : 1)
            .animation(Theme.quick, value: configuration.isPressed)
    }
}

/// Unsent text & pasted images per conversation, kept across switching (text also persists across relaunch).
/// Keeps an in-memory cache and debounces UserDefaults writes so typing never hits disk/plist on every keystroke.
enum Drafts {
    private static let key = "composer.drafts"
    private static var textCache: [String: String]? = nil
    private static var imageStore = [String: [DraftImage]]()
    private static var flushWork: DispatchWorkItem? = nil
    private static var observingTerminate = false

    private static func ensureCache() -> [String: String] {
        if let textCache { return textCache }
        let loaded = (UserDefaults.standard.dictionary(forKey: key) as? [String: String]) ?? [:]
        textCache = loaded
        if !observingTerminate {
            observingTerminate = true
            NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { _ in
                flushNow()
            }
        }
        return loaded
    }

    static func load(_ session: String) -> String {
        ensureCache()[session] ?? ""
    }
    static func save(_ text: String, for session: String) {
        var all = ensureCache()
        let hadKey = all[session] != nil
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let willHaveKey = !clean.isEmpty
        if clean.isEmpty { all[session] = nil } else { all[session] = text }
        if all.count > 200 { all = Dictionary(uniqueKeysWithValues: all.prefix(200).map { ($0.key, $0.value) }) }
        textCache = all
        if hadKey != willHaveKey {
            NotificationCenter.default.post(name: changed, object: nil)
        }
        flushWork?.cancel()
        let work = DispatchWorkItem { flushNow() }
        flushWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45, execute: work)
    }
    static func flushNow() {
        flushWork?.cancel()
        flushWork = nil
        if let textCache { UserDefaults.standard.set(textCache, forKey: key) }
    }
    static func loadImages(_ session: String) -> [DraftImage] {
        imageStore[session] ?? []
    }
    static func saveImages(_ list: [DraftImage], for session: String) {
        let before = keys
        if list.isEmpty {
            imageStore[session] = nil
        } else {
            imageStore[session] = list
            // Cap in-memory image drafts to 24 conversations so RAM stays bounded.
            if imageStore.count > 24, let drop = imageStore.keys.first(where: { $0 != session }) {
                imageStore[drop] = nil
            }
        }
        if before != keys { NotificationCenter.default.post(name: changed, object: nil) }
    }
    static let changed = Notification.Name("OneCodeDraftsChanged")
    static var keys: Set<String> {
        Set(ensureCache().keys).union(imageStore.keys)
    }
}

/// Opens a project on this Mac in the tools people already use.
enum ProjectOpener {
    struct Editor { let name: String; let url: URL }
    /// The first installed of Cursor, VS Code, Zed, Xcode.
    static var editor: Editor? {
        for (name, id) in [("Cursor", "com.todesktop.230313mzl4w4u92"), ("VS Code", "com.microsoft.VSCode"), ("Zed", "dev.zed.Zed"), ("Xcode", "com.apple.dt.Xcode")] {
            if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) { return Editor(name: name, url: url) }
        }
        return nil
    }
    static func open(_ path: String, with app: URL) {
        NSWorkspace.shared.open([URL(fileURLWithPath: path)], withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration())
    }
    static func terminal(_ path: String) {
        guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Terminal") else { return }
        open(path, with: app)
    }
    /// Opens a local Codex Desktop conversation via `codex://threads/<id>`, falling back to launching Codex / ChatGPT.
    static func codex(sessionId: String) {
        if !sessionId.isEmpty, let deep = URL(string: "codex://threads/\(sessionId)"),
           NSWorkspace.shared.urlForApplication(toOpen: deep) != nil {
            NSWorkspace.shared.open(deep)
            return
        }
        for id in ["com.openai.codex", "com.openai.chat"] {
            if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
                NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration())
                return
            }
        }
        for path in ["/Applications/Codex.app", "/Applications/ChatGPT.app"] where FileManager.default.fileExists(atPath: path) {
            NSWorkspace.shared.open(URL(fileURLWithPath: path))
            return
        }
    }
    /// A .command file runs in Terminal without needing automation permission.
    static func ssh(_ host: String, _ path: String) {
        let quoted = path.replacingOccurrences(of: "'", with: "'\\''")
        let script = "#!/bin/sh\nrm -f \"$0\"\nexec ssh -t \(host) 'cd \(quoted) && exec $SHELL -l'\n"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("onecode-\(UUID().uuidString.prefix(6)).command")
        do {
            try script.write(to: url, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
            NSWorkspace.shared.open(url)
        } catch {}
    }
}

/// Small labelled chip in the conversation header (machine, project).
private struct HeaderChip: View {
    var symbol: String? = nil
    var agent: String? = nil
    let text: String
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        HStack(spacing: 3) {
            if let agent { AgentMark(agent: agent, size: 10) }
            if let symbol { Image(systemName: symbol).font(.system(size: 9)) }
            Text(verbatim: text).lineLimit(1)
        }
        .foregroundStyle(Theme.text2(scheme))
        .padding(.horizontal, 6).frame(height: 18)
        .background(Theme.subtle(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.chip, style: .continuous))
    }
}

/// Status dot; an accent Core Animation spinner while the agent is replying (0% SwiftUI frame cost).
private struct LiveDot: View {
    let color: Color
    let pulsing: Bool
    var body: some View {
        if pulsing { AccentSpinner(size: 11, lineWidth: 1.6) }
        else { Circle().fill(color).frame(width: 6, height: 6) }
    }
}

// MARK: - Unified File & Image Preview Sheet (local Mac & remote SSH hosts)

struct FilePreviewTarget: Identifiable, Equatable {
    let id = UUID()
    let path: String
    let line: Int?
    var endLine: Int? = nil
    var reviewComments: [Markdown.CodeComment]? = nil
    var reviewIndex: Int = 0

    static func parse(_ raw: String) -> Self {
        var s = raw.trimmingCharacters(in: CharacterSet(charactersIn: "<> \t\n"))
        var line: Int? = nil
        var endLine: Int? = nil
        if s.lowercased().hasPrefix("file://") {
            if let u = URL(string: s), u.isFileURL {
                if let frag = u.fragment { let r = parseRange(frag); line = r.0; endLine = r.1 }
                s = u.path
            } else {
                s = String(s.dropFirst(7))
            }
        }
        if let hash = s.lastIndex(of: "#") {
            let frag = String(s[s.index(after: hash)...])
            let r = parseRange(frag)
            if let n = r.0 {
                line = line ?? n
                endLine = endLine ?? r.1
                s = String(s[..<hash])
            }
        }
        let tail = s.split(separator: "/").last.map(String.init) ?? s
        if let rx = try? NSRegularExpression(pattern: #":(\d+)(?::\d+)?(?:-(\d+))?$"#),
           let m = rx.firstMatch(in: tail, range: NSRange(tail.startIndex..., in: tail)),
           let r = Range(m.range(at: 1), in: tail), let n = Int(tail[r]),
           let fullRange = Range(m.range, in: tail) {
            line = line ?? n
            if m.range(at: 2).location != NSNotFound, let er = Range(m.range(at: 2), in: tail) {
                endLine = endLine ?? Int(tail[er])
            }
            s = String(s.dropLast(tail.distance(from: fullRange.lowerBound, to: tail.endIndex)))
        }
        let decoded = s.removingPercentEncoding ?? s
        return Self(path: decoded, line: line, endLine: endLine)
    }

    private static func parseRange(_ frag: String) -> (Int?, Int?) {
        let parts = frag.trimmingCharacters(in: .whitespaces).split(separator: "-")
        func num(_ sub: Substring) -> Int? {
            let body = sub.hasPrefix("L") || sub.hasPrefix("l") ? sub.dropFirst() : sub
            let digits = body.prefix { $0.isNumber }
            return digits.isEmpty ? nil : Int(digits)
        }
        guard let first = parts.first.flatMap(num) else { return (nil, nil) }
        let second = parts.count > 1 ? num(parts[1]) : nil
        return (first, second)
    }
}

private struct RemoteFilePayload: Decodable {
    let kind: String
    let path: String
    let text: String?
    let truncated: Bool?
    let size: Int?
    let mediaType: String?
    let data: String?
    let entries: [String]?
}

struct FilePreviewPane: View {
    let host: String
    let root: String
    let agent: String
    let target: FilePreviewTarget
    @Binding var maximized: Bool
    let reserveControls: Bool
    var openChanges: (() -> Void)? = nil
    var selectTarget: ((FilePreviewTarget) -> Void)? = nil
    let close: () -> Void
    @Environment(\.colorScheme) private var scheme
    @State private var payload: RemoteFilePayload?
    @State private var error: String?
    @State private var loading = true
    @State private var hideCommentCard = false
    @State private var renderMarkdown = true
    @State private var wrapCode = false

    private var displayName: String {
        URL(fileURLWithPath: payload?.path ?? target.path).lastPathComponent
    }
    private var resolvedPath: String { payload?.path ?? target.path }
    private var isMarkdownFile: Bool {
        let ext = URL(fileURLWithPath: resolvedPath).pathExtension.lowercased()
        return ext == "md" || ext == "markdown"
    }
    private var activeComment: Markdown.CodeComment? {
        guard let list = target.reviewComments, list.indices.contains(target.reviewIndex) else { return nil }
        return list[target.reviewIndex]
    }
    private var lineBadge: String? {
        guard let start = target.line else { return nil }
        if let end = target.endLine, end > start { return "L\(start)–\(end)" }
        return "L\(start)"
    }
    private func stepComment(_ delta: Int) {
        guard let list = target.reviewComments, !list.isEmpty else { return }
        let next = (target.reviewIndex + delta + list.count) % list.count
        let c = list[next]
        hideCommentCard = false
        selectTarget?(FilePreviewTarget(path: c.file, line: c.start > 0 ? c.start : nil,
                                        endLine: c.end > c.start ? c.end : nil,
                                        reviewComments: list, reviewIndex: next))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Top bar: quick `变更` tab pill + active file tab + line range badge + actions (Codex-style).
            HStack(spacing: 7) {
                if let openChanges {
                    Button(action: openChanges) {
                        HStack(spacing: 4) {
                            Image(systemName: "square.split.2x1").font(.system(size: 10.5))
                            Text("变更").font(.system(size: 11.5))
                        }
                        .foregroundStyle(Theme.text2(scheme))
                        .padding(.horizontal, 7).frame(height: 24)
                        .background(Theme.subtle(scheme), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }.buttonStyle(.plain).help("切换到 Git 变更").fixedSize()
                }
                Image(systemName: payload?.kind == "image" ? "photo" : payload?.kind == "dir" ? "folder" : "doc.text")
                    .font(.system(size: 12.5)).foregroundStyle(Theme.accent(scheme))
                Text(verbatim: displayName).font(.system(size: 13, weight: .semibold)).lineLimit(1).truncationMode(.middle)
                    .layoutPriority(1)
                Spacer(minLength: 4)
                if payload?.kind == "text" {
                    if isMarkdownFile {
                        Button { renderMarkdown.toggle() } label: {
                            Text(renderMarkdown ? "源码" : "预览").font(.system(size: 11, weight: .medium))
                                .foregroundStyle(Theme.accent(scheme))
                                .padding(.horizontal, 6).frame(height: 22)
                                .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 5))
                        }.buttonStyle(.plain).help(renderMarkdown ? "查看 Markdown 源码" : "渲染 Markdown 预览").fixedSize()
                    }
                    if !isMarkdownFile || !renderMarkdown {
                        Button { wrapCode.toggle() } label: {
                            Image(systemName: "text.word.spacing")
                                .foregroundStyle(wrapCode ? Theme.accent(scheme) : Theme.text2(scheme))
                        }.help(wrapCode ? "取消自动换行" : "自动换行").accessibilityLabel("自动换行")
                    }
                }
                Button { Clipboard.copy(resolvedPath) } label: { Image(systemName: "doc.on.doc") }
                    .help("复制路径").accessibilityLabel("复制路径")
                if host == "local", let p = payload?.path {
                    Button { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: p)]) } label: { Image(systemName: "folder") }
                        .help("在访达中显示").accessibilityLabel("在访达中显示")
                    Button { NSWorkspace.shared.open(URL(fileURLWithPath: p)) } label: { Image(systemName: "arrow.up.forward.app") }
                        .help("用默认应用打开").accessibilityLabel("用默认应用打开")
                } else if payload?.kind == "image" || payload?.kind == "text" {
                    Button { openRemoteInTemp() } label: { Image(systemName: "arrow.up.forward.app") }
                        .help("用本机应用打开").accessibilityLabel("用本机应用打开")
                }
                Button { maximized.toggle() } label: {
                    Image(systemName: maximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                }
                .accessibilityLabel(maximized ? "还原代码侧栏" : "展开代码侧栏")
                .help(maximized ? "恢复分栏" : "展开查看")
                Button(action: close) { Image(systemName: "xmark") }.help("关闭侧栏")
            }
            .buttonStyle(ChromeIconStyle())
            .padding(.leading, reserveControls ? MacChrome.windowControlsInset : 12)
            .padding(.trailing, 12).frame(height: MacChrome.barHeight)
            Divider()
            HStack(spacing: 6) {
                Text(verbatim: resolvedPath).font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Theme.text3(scheme)).lineLimit(1).truncationMode(.middle)
                    .help(resolvedPath)
                Spacer(minLength: 4)
                if let lineBadge {
                    Text(lineBadge).font(.system(size: 10.5, weight: .medium)).monospacedDigit()
                        .foregroundStyle(Theme.accent(scheme))
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 4))
                        .fixedSize()
                }
                if host != "local" {
                    Text(verbatim: host).font(.system(size: 10)).foregroundStyle(Theme.text3(scheme))
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Theme.subtle(scheme), in: RoundedRectangle(cornerRadius: 4))
                        .fixedSize()
                }
            }
            .padding(.horizontal, 12).frame(height: 28)
            .background(Theme.subtle(scheme).opacity(0.5))
            Divider()
            if let comment = activeComment, let list = target.reviewComments, !hideCommentCard {
                reviewCallout(comment, index: target.reviewIndex, total: list.count)
                Divider()
            }
            Group {
                if loading {
                    VStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("正在读取文件…").font(.system(size: 12)).foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let error {
                    VStack(spacing: 10) {
                        Image(systemName: "doc.questionmark").font(.system(size: 26)).foregroundStyle(.secondary)
                        Text(verbatim: error).font(.system(size: 12.5)).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            .textSelection(.enabled).padding(.horizontal, 24)
                        Button("复制路径") { Clipboard.copy(target.path) }.controlSize(.small)
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let payload {
                    switch payload.kind {
                    case "image":
                        if let b64 = payload.data, let data = Data(base64Encoded: b64), let ns = NSImage(data: data) {
                            ScrollView([.horizontal, .vertical]) {
                                Image(nsImage: ns).resizable().scaledToFit().frame(maxWidth: 960, maxHeight: 720)
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                    .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.border(scheme), lineWidth: 1) }
                                    .padding(16)
                            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            Text("图片解码失败").foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                        }
                    case "text":
                        let ext = URL(fileURLWithPath: resolvedPath).pathExtension.lowercased()
                        let lang = ["py": "python", "js": "javascript", "mjs": "javascript", "ts": "typescript",
                                    "swift": "swift", "rs": "rust", "go": "go", "sh": "bash", "json": "json",
                                    "md": "markdown", "yml": "yaml", "yaml": "yaml", "css": "css", "html": "html"][ext] ?? ext
                        VStack(spacing: 0) {
                            if isMarkdownFile && renderMarkdown {
                                ScrollView {
                                    MarkdownView(text: payload.text ?? "")
                                        .padding(18)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                            } else {
                                NativeCodePreview(text: payload.text ?? "", language: lang,
                                                  targetLine: target.line, endLine: target.endLine,
                                                  wrap: wrapCode, dark: scheme == .dark)
                                    .id("\(target.id)-\(wrapCode)")
                                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                            }
                            if payload.truncated == true {
                                Divider()
                                HStack {
                                    Text("文件较大，已显示前 512 KB 内容").font(.system(size: 11)).foregroundStyle(.secondary)
                                    Spacer()
                                }.padding(.horizontal, 14).padding(.vertical, 6).background(Theme.subtle(scheme))
                            }
                        }
                    case "dir":
                        List(payload.entries ?? [], id: \.self) { entry in
                            Label(entry, systemImage: entry.hasSuffix("/") ? "folder" : "doc")
                                .font(.system(size: 12, design: .monospaced))
                        }
                    default:
                        VStack(spacing: 8) {
                            Image(systemName: "doc.zipper").font(.system(size: 26)).foregroundStyle(.secondary)
                            Text("二进制文件（\(payload.size.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? "未知大小")）")
                                .font(.system(size: 12.5)).foregroundStyle(.secondary)
                        }.frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
        }
        .background(DeskInk.paper(scheme))
        .task(id: target.id) { hideCommentCard = false; renderMarkdown = target.line == nil; await load() }
    }

    private func reviewCallout(_ comment: Markdown.CodeComment, index: Int, total: Int) -> some View {
        let rangeLabel = comment.end > comment.start ? "第 L\(comment.start) 至 L\(comment.end) 行的评论" : "第 L\(comment.start) 行的评论"
        let sevColor: Color = comment.severity == "P0" ? Theme.error(scheme)
            : comment.severity == "P1" ? Theme.warn(scheme) : Theme.accent(scheme)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                AgentMark(agent: agent, size: 14)
                Text(agent).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text2(scheme))
                Spacer(minLength: 6)
                Text(rangeLabel).font(.system(size: 11)).foregroundStyle(Theme.text3(scheme)).monospacedDigit()
                if total > 1 {
                    Text("\(index + 1)/\(total)").font(.system(size: 11)).foregroundStyle(Theme.text3(scheme)).monospacedDigit()
                    Button { stepComment(-1) } label: { Image(systemName: "chevron.up").font(.system(size: 10, weight: .semibold)) }
                        .buttonStyle(.plain).foregroundStyle(Theme.text2(scheme)).help("上一条评论")
                    Button { stepComment(1) } label: { Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold)) }
                        .buttonStyle(.plain).foregroundStyle(Theme.text2(scheme)).help("下一条评论")
                }
                Button { hideCommentCard = true } label: { Image(systemName: "xmark").font(.system(size: 10, weight: .semibold)) }
                    .buttonStyle(.plain).foregroundStyle(Theme.text3(scheme)).help("隐藏评论卡片")
            }
            HStack(spacing: 6) {
                if let sev = comment.severity {
                    Text(sev).font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(sevColor)
                        .padding(.horizontal, 5).frame(height: 17)
                        .background(sevColor.opacity(scheme == .dark ? 0.18 : 0.12), in: RoundedRectangle(cornerRadius: 4))
                }
                Text(verbatim: comment.cleanTitle).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.text1(scheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !comment.body.isEmpty {
                Text(verbatim: comment.body).font(.system(size: 12.5)).foregroundStyle(Theme.text2(scheme))
                    .lineSpacing(5).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .background(Theme.raised(scheme))
    }

    @MainActor private func load() async {
        loading = true; error = nil
        do {
            let result: RemoteFilePayload = try await Worker.call(["--host", host, "read-file", target.path, "--root", root])
            if !Task.isCancelled { payload = result }
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
        loading = false
    }

    private func openRemoteInTemp() {
        guard let payload else { return }
        let name = URL(fileURLWithPath: payload.path).lastPathComponent
        let dest = FileManager.default.temporaryDirectory.appendingPathComponent("OneCode-" + UUID().uuidString.prefix(6) + "-" + name)
        do {
            if payload.kind == "image", let b64 = payload.data, let data = Data(base64Encoded: b64) {
                try data.write(to: dest)
            } else if let text = payload.text {
                try Data(text.utf8).write(to: dest)
            }
            NSWorkspace.shared.open(dest)
        } catch { self.error = error.localizedDescription }
    }
}

/// Fast native AppKit code viewer with line numbers and multi-line range highlight (e.g. L152–155).
private struct NativeCodePreview: NSViewRepresentable {
    let text: String
    let language: String
    let targetLine: Int?
    var endLine: Int? = nil
    var wrap: Bool = false
    let dark: Bool

    final class TextView: NSTextView {
        var highlightRange: NSRange?
        var isDark = false
        override func drawBackground(in rect: NSRect) {
            super.drawBackground(in: rect)
            guard let hr = highlightRange, let layout = layoutManager, let container = textContainer,
                  hr.location < (textStorage?.length ?? 0) else { return }
            let glyphs = layout.glyphRange(forCharacterRange: hr, actualCharacterRange: nil)
            guard glyphs.location != NSNotFound, glyphs.length > 0 else { return }
            let box = layout.boundingRect(forGlyphRange: glyphs, in: container)
                .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
            Theme.inkNS.withAlphaComponent(isDark ? 0.22 : 0.12).setFill()
            NSRect(x: 0, y: box.minY, width: max(bounds.width, visibleRect.maxX), height: box.height).fill()
            // Subtle 2.5 pt left accent bar along the commented line range.
            Theme.inkNS.withAlphaComponent(isDark ? 0.75 : 0.55).setFill()
            NSRect(x: 0, y: box.minY, width: 3, height: box.height).fill()
        }
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 880, height: 600))
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = !wrap
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        let tv = TextView(frame: NSRect(x: 0, y: 0, width: 880, height: 600))
        tv.isEditable = false
        tv.isSelectable = true
        tv.drawsBackground = false
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = !wrap
        tv.autoresizingMask = wrap ? [.width] : []
        tv.minSize = NSSize(width: wrap ? 200 : 600, height: 0)
        tv.textContainerInset = NSSize(width: 14, height: 12)
        tv.textContainer?.widthTracksTextView = wrap
        tv.textContainer?.containerSize = NSSize(width: wrap ? 420 : CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        scroll.documentView = tv
        populate(tv, in: scroll)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let tv = scroll.documentView as? TextView, tv.isDark != dark else { return }
        populate(tv, in: scroll)
    }

    private func populate(_ tv: TextView, in scroll: NSScrollView) {
        tv.isDark = dark
        let lines = text.components(separatedBy: "\n")
        let gutterWidth = max(3, String(lines.count).count)
        let font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        let numColor = NSColor.tertiaryLabelColor
        let bodyColor = NSColor.labelColor
        let para = NSMutableParagraphStyle(); para.lineSpacing = 3
        let out = NSMutableAttributedString()
        var targetStartOffset: Int?
        var targetEndOffset: Int?
        let hiStart = targetLine
        let hiEnd = max(targetLine ?? 0, endLine ?? targetLine ?? 0)
        let useHighlight = text.utf8.count <= 120_000 && !language.isEmpty
        for (i, line) in lines.enumerated() {
            let num = i + 1
            let start = out.length
            let prefix = String(format: "%\(gutterWidth)d  ", num)
            out.append(NSAttributedString(string: prefix, attributes: [.font: font, .foregroundColor: numColor, .paragraphStyle: para]))
            let piece = NSMutableAttributedString(string: line + (i < lines.count - 1 ? "\n" : ""),
                                                  attributes: [.font: font, .foregroundColor: bodyColor, .paragraphStyle: para])
            if useHighlight && !line.isEmpty {
                let hi = CodePanel.highlighted(line, language: language, dark: dark)
                for run in hi.runs {
                    guard let c = run.swiftUI.foregroundColor else { continue }
                    let lo = hi.characters.distance(from: hi.startIndex, to: run.range.lowerBound)
                    let len = hi.characters.distance(from: run.range.lowerBound, to: run.range.upperBound)
                    let r = NSRange(String(line.prefix(lo)).utf16.count..<String(line.prefix(lo + len)).utf16.count)
                    if NSMaxRange(r) <= piece.length { piece.addAttribute(.foregroundColor, value: NSColor(c), range: r) }
                }
            }
            out.append(piece)
            if let hiStart, num >= hiStart && num <= hiEnd {
                if targetStartOffset == nil { targetStartOffset = start }
                targetEndOffset = out.length
            }
        }
        let targetRange: NSRange? = targetStartOffset.flatMap { lo in
            targetEndOffset.map { hi in NSRange(location: lo, length: max(1, hi - lo)) }
        }
        tv.textStorage?.setAttributedString(out)
        if !wrap, let layout = tv.layoutManager, let container = tv.textContainer {
            layout.ensureLayout(for: container)
            let used = layout.usedRect(for: container)
            let w = max(ceil(used.width) + 40, max(scroll.contentSize.width, 720))
            let h = max(ceil(used.height) + 32, scroll.contentSize.height)
            tv.setFrameSize(NSSize(width: w, height: h))
        }
        tv.highlightRange = targetRange
        if let targetRange {
            DispatchQueue.main.async {
                tv.scrollRangeToVisible(targetRange)
                tv.needsDisplay = true
            }
        }
    }
}
