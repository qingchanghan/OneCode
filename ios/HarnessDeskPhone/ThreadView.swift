import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import ImageIO

struct ThreadView: View {
    let session: PhoneSession
    let relay: PhoneRelay
    let host: String
    @Binding var draft: String

    @Environment(\.scenePhase) private var phase
    @Environment(\.colorScheme) private var scheme
    @State private var page: History?
    @State private var before: Int?
    @State private var owner: Owner?
    @State private var historyError: String?
    @State private var statusError: String?
    @State private var delivery: Delivery?
    @State private var picked: PhotosPickerItem?
    @State private var photo: PhoneImage?
    @State private var info: NativeInfo?
    @State private var details = false
    @State private var showingChanges = false
    @State private var settings = false
    @State private var modelID = ""
    @State private var effort = ""
    @State private var tier = ""
    @State private var loadingImage = false
    @State private var submitting = false
    @State private var revision = 0
    @State private var planRevision = 1
    @State private var planMemo = TranscriptPlanMemo()
    @State private var following = true
    @State private var scrollToBottomToken = 0
    @State private var pending = [String]()
    @State private var loadingOlder = false
    @State private var loadingNewer = false
    @State private var refreshingLatest = false
    @State private var olderError: String?
    @State private var lastAutoOlderAt = Date.distantPast
    @State private var lastAutoNewerAt = Date.distantPast
    @State private var isPrepending = false
    @State private var stopping = false
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var renamedTo: String?
    private var displayTitle: String { renamedTo ?? session.shortTitle }
    @State private var finding = false
    @State private var findText = ""
    @State private var hitIndex = 0
    private var hits: [Int] { page.map { TranscriptView.matches($0.items, start: $0.start, query: findText) } ?? [] }
    @FocusState private var editing: Bool

    private struct Delivery: Equatable { let text: String; let error: Bool }
    private struct PollKey: Equatable { let active: Bool; let before: Int?; let revision: Int }
    private struct ScrollEdges: Equatable { let nearBottom, nearTop, pullUp: Bool }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        if let page {
                            if page.start > 0 {
                                HStack(spacing: 8) {
                                    if loadingOlder {
                                        ProgressView().controlSize(.small)
                                        Text("正在加载更早的消息…").font(.footnote).foregroundStyle(.secondary)
                                    } else if let olderError {
                                        Text(olderError).font(.caption).foregroundStyle(.orange).lineLimit(1)
                                        Button("重试") { Task { await loadOlder(proxy: proxy) } }.font(.footnote)
                                    } else {
                                        Button { Task { await loadOlder(proxy: proxy) } } label: {
                                            Label("下滑自动加载更早消息", systemImage: "arrow.down").font(.caption).foregroundStyle(.tertiary)
                                        }.buttonStyle(.plain)
                                    }
                                }.frame(maxWidth: .infinity).padding(.bottom, 4)
                            }
                            TranscriptView(events: page.items, start: page.start, agent: session.agent,
                                           revision: planRevision, memo: planMemo,
                                           isRunning: owner?.running == true && before == nil,
                                           highlight: finding && !hits.isEmpty ? hits[min(hitIndex, hits.count - 1)] : nil)
                            if before == nil {
                                ForEach(pending, id: \.self) { text in
                                    HStack(alignment: .bottom, spacing: 6) {
                                        Spacer(minLength: 44)
                                        ProgressView().controlSize(.mini).padding(.bottom, 8)
                                        Text(verbatim: text).padding(.vertical, 10).padding(.horizontal, 14)
                                            .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 16))
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                            if owner?.running == true && before == nil {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text("执行中…").font(.footnote).foregroundStyle(.secondary)
                                }
                            }
                            if loadingNewer || refreshingLatest {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text("正在加载最新消息…").font(.footnote).foregroundStyle(.secondary)
                                }.frame(maxWidth: .infinity).padding(.top, 2)
                            }
                            if page.items.isEmpty {
                                ContentUnavailableView("暂无消息", systemImage: "bubble.left",
                                                       description: Text(owner?.connected == true ? "在下面写第一条消息。" : "这个会话还没有内容。"))
                                    .padding(.top, 60)
                            }
                        } else if historyError == nil {
                            ProgressView("正在读取会话").frame(maxWidth: .infinity).padding(.top, 60)
                        }
                        if let historyError {
                            VStack(spacing: 10) {
                                Image(systemName: "exclamationmark.triangle").font(.title2).foregroundStyle(.orange)
                                Text(historyError).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                                Button("重试") { Task { await refreshPage() } }.buttonStyle(.bordered)
                            }.frame(maxWidth: .infinity).padding(.top, 40)
                        }
                    }.padding(.horizontal, 14).padding(.top, 16).padding(.bottom, 12)
                    Color.clear.frame(height: 1).id("end")
                }
            }
            .defaultScrollAnchor(before == nil ? .bottom : .top, for: .initialOffset)
            // Keep the newest message in view while it grows, unless the reader scrolled up or we are prepending older rows.
            .defaultScrollAnchor(before == nil && following && !isPrepending ? .bottom : nil, for: .sizeChanges)
            .onScrollGeometryChange(for: ScrollEdges.self) { geometry in
                let maxContentY = geometry.contentSize.height + geometry.contentInsets.bottom
                let distBottom = maxContentY - geometry.visibleRect.maxY
                let topEdge = geometry.visibleRect.minY + geometry.contentInsets.top
                let scrollable = geometry.contentSize.height > max(240, geometry.containerSize.height * 0.65)
                let nearBottom = distBottom < 120
                let nearTop = scrollable && topEdge < 140
                let pullUp = scrollable && (geometry.visibleRect.maxY - maxContentY) > 34
                return ScrollEdges(nearBottom: nearBottom, nearTop: nearTop, pullUp: pullUp)
            } action: { old, edges in
                following = edges.nearBottom
                // 下滑（滚近顶部）：自动加载此前的消息
                if edges.nearTop && !old.nearTop, let p = page, p.start > 0, !loadingOlder {
                    Task { await loadOlder(proxy: proxy) }
                }
                // 上滑（滚近底部）：如果在更早分页则自动往后翻页；已在最新底部且继续上拉则立即刷新最新消息
                if edges.nearBottom && !old.nearBottom, before != nil, !loadingNewer {
                    Task { await loadNewer(proxy: proxy) }
                } else if edges.pullUp && !old.pullUp, before == nil, !refreshingLatest {
                    Task { await refreshLatest(proxy: proxy) }
                }
            }
            .onChange(of: page?.items) { old, _ in
                guard !isPrepending, before == nil && (following || old == nil) else { return }
                proxy.scrollTo("end", anchor: .bottom)
                // Lazy rows settle their heights after the first pass; land on the real bottom.
                Task { try? await Task.sleep(for: .milliseconds(120)); if !isPrepending { proxy.scrollTo("end", anchor: .bottom) } }
            }
            .onChange(of: scrollToBottomToken) { _, _ in
                guard !isPrepending, before == nil else { return }
                following = true
                withAnimation { proxy.scrollTo("end", anchor: .bottom) }
                Task {
                    try? await Task.sleep(for: .milliseconds(140))
                    if !isPrepending && before == nil {
                        following = true
                        proxy.scrollTo("end", anchor: .bottom)
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: findText) { _, _ in hitIndex = max(0, hits.count - 1); jumpTo(proxy) }
            .onChange(of: hitIndex) { _, _ in jumpTo(proxy) }
            .onChange(of: hits.count) { old, new in
                // Matches can arrive after the query (history still loading): start at the newest.
                if old == 0 && new > 0 { hitIndex = new - 1; jumpTo(proxy) }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if finding {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                        TextField("在此会话中查找", text: $findText).textInputAutocapitalization(.never).autocorrectionDisabled()
                        if !findText.isEmpty {
                            Text(hits.isEmpty ? "无结果" : "\(min(hitIndex, hits.count - 1) + 1)/\(hits.count)")
                                .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                        }
                        Button { if !hits.isEmpty { hitIndex = (hitIndex - 1 + hits.count) % hits.count } } label: { Image(systemName: "chevron.up") }.disabled(hits.isEmpty).accessibilityLabel("上一个匹配")
                        Button { if !hits.isEmpty { hitIndex = (hitIndex + 1) % hits.count } } label: { Image(systemName: "chevron.down") }.disabled(hits.isEmpty).accessibilityLabel("下一个匹配")
                        Button("完成") { finding = false; findText = "" }.fontWeight(.semibold)
                    }.font(.subheadline).padding(.horizontal, 14).padding(.vertical, 9).background(.bar)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if !following && before == nil && page?.items.isEmpty == false {
                    Button { withAnimation { proxy.scrollTo("end", anchor: .bottom) } } label: {
                        Image(systemName: "arrow.down").font(.system(size: 14, weight: .semibold))
                            .frame(width: 36, height: 36).background(DeskInk.raised(scheme), in: Circle())
                            .overlay { Circle().strokeBorder(Color.primary.opacity(0.12)) }
                            .shadow(color: .black.opacity(0.12), radius: 5, y: 2)
                    }.padding(.trailing, 16).padding(.bottom, 10).accessibilityLabel("回到最新")
                }
            }
        }
        .environment(\.sessionImage) { ref in
            var cmd = Command(op: ref.nativeId == nil ? "image" : "attachment", agent: session.agent, id: session.id)
            cmd.index = ref.index; cmd.part = ref.part; cmd.attachmentId = ref.nativeId
            return try await relay.call(cmd, as: ImageBytes.self)
        }
        .environment(\.compose, owner?.connected == true ? { text in
            draft = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : draft + "\n" + text
            editing = true
        } : nil)
        .background(DeskInk.paper(scheme))
        .toolbar(.visible, for: .navigationBar)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button { details = true } label: {
                    VStack(spacing: 1) {
                        Text(verbatim: displayTitle).font(.subheadline.weight(.semibold)).lineLimit(1)
                            .foregroundStyle(.primary)
                        HStack(spacing: 4) {
                            Circle().fill(statusColor).frame(width: 5, height: 5)
                            Text([host, session.agent, statusText].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                }.buttonStyle(.plain).accessibilityLabel("会话详情")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("会话详情", systemImage: "info.circle") { details = true }
                    Button("在会话中查找", systemImage: "magnifyingglass") { finding = true }
                    if owner?.connected == true {
                        Button("重命名", systemImage: "pencil") { newTitle = displayTitle; renaming = true }
                    }
                    if page?.items.contains(where: { $0.activityType == "diff" }) == true {
                        Button("本页变更", systemImage: "plus.forwardslash.minus") { showingChanges = true }
                    }
                    Divider()
                    Button("复制本页对话", systemImage: "doc.on.doc") { Clipboard.copy(transcriptMarkdown) }
                    if let last = page?.items.last(where: { $0.kind == "assistant" && !$0.isActivity }) {
                        Button("复制最后一条回复", systemImage: "text.quote") { Clipboard.copy(last.text) }
                    }
                    Button("复制会话 ID", systemImage: "number") { Clipboard.copy(session.id) }
                    if !session.project.isEmpty {
                        Button("复制项目路径", systemImage: "folder") { Clipboard.copy(session.project) }
                    }
                    if before != nil { Divider(); Button("回到最新", systemImage: "arrow.down") { selectPage(nil) } }
                } label: { Image(systemName: "ellipsis.circle").accessibilityLabel("会话操作") }
            }
        }
        .sheet(isPresented: $showingChanges) { changesSheet }
        .alert("重命名会话", isPresented: $renaming) {
            TextField("标题", text: $newTitle)
            Button("取消", role: .cancel) {}
            Button("重命名") {
                let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !title.isEmpty else { return }
                Task {
                    do {
                        var command = Command(op: "rename", agent: session.agent, id: session.id, text: title)
                        command.project = nil
                        _ = try await relay.call(command, as: Receipt.self)
                        renamedTo = title
                    } catch { delivery = Delivery(text: error.localizedDescription, error: true) }
                }
            }
        } message: { Text("新标题会写回原生会话。") }
        .sheet(isPresented: $details) { detailsSheet }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 6) {
                let activeTodos = page?.todos ?? []
                if !activeTodos.isEmpty && before == nil {
                    TaskDockCard(tasks: activeTodos, isRunning: owner?.running == true, compact: true)
                        .padding(.horizontal, 12)
                }
                if let queued = owner?.queued, !queued.isEmpty, before == nil {
                    QueuedMessagesDock(
                        items: queued,
                        running: owner?.running == true,
                        compact: true,
                        onEdit: { item, newText in Task { await mutateQueue(item, action: "edit", text: newText) } },
                        onRemove: { item in Task { await mutateQueue(item, action: "remove") } },
                        onSteer: { item in Task { await mutateQueue(item, action: "steer") } }
                    )
                    .padding(.horizontal, 12)
                }
                composer
            }
        }
        .task(id: session.identity) {
            info = try? await relay.call(Command(op: "info", agent: session.agent, id: session.id), as: NativeInfo.self)
            let env = ProcessInfo.processInfo.environment
            switch env["ONECODE_SCREEN"] {
            case "details": details = true
            case "settings": settings = true
            case "find": finding = true; findText = env["ONECODE_FIND"] ?? ""
            default: break
            }
            // Development aid: type and send a message once connected.
            if let text = env["ONECODE_SEND"], !text.isEmpty {
                for _ in 0..<40 where owner?.connected != true { try? await Task.sleep(for: .milliseconds(250)) }
                draft = text
                if canSubmit { submit("send") }
            }
        }
        .onChange(of: phase) { _, next in if next != .active { owner = nil } }
        .task(id: PollKey(active: phase == .active, before: before, revision: revision)) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                async let state: Void = refreshOwner()
                await refreshPage()
                await state
                do { try await Task.sleep(for: .milliseconds(before == nil && page?.revision != nil && historyError == nil ? 100 : 3000)) } catch { return }
            }
        }
    }

    private func jumpTo(_ proxy: ScrollViewProxy) {
        guard finding, !hits.isEmpty else { return }
        withAnimation { proxy.scrollTo("block-\(hits[min(hitIndex, hits.count - 1)])", anchor: .center) }
    }

    private var stopPrimary: Bool { draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && photo == nil }

    private var statusColor: Color {
        if statusError != nil { return .orange }
        guard let owner else { return .secondary.opacity(0.5) }
        return owner.running ? Theme.running(scheme) : owner.connected ? Theme.ok(scheme) : Theme.text3(scheme)
    }
    private var statusText: String {
        if statusError != nil { return "连接异常" }
        guard let owner else { return "检查中" }
        return owner.running ? "正在回复" : owner.connected ? "已连接" : "只读"
    }
    private var transcriptMarkdown: String {
        (page?.items ?? []).filter { ["user", "assistant"].contains($0.kind) && !$0.isActivity }
            .map { ($0.kind == "user" ? "**用户**" : "**" + session.agent + "**") + "\n\n" + ($0.kind == "user" ? $0.displayText : $0.text) }
            .joined(separator: "\n\n---\n\n")
    }

    private var changesSheet: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(Array((page?.items ?? []).enumerated()), id: \.offset) { _, event in
                        if event.activityType == "diff" { CodePanel(fenced: "diff\n" + event.text) }
                    }
                }.padding()
            }.navigationTitle("本页变更").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { showingChanges = false } }
        }
    }

    private var detailsSheet: some View {
        NavigationStack {
            ScrollView {
                SessionDetails(machine: host, project: session.project, agent: session.agent,
                               status: statusError ?? owner?.detail ?? statusText,
                               usage: page?.usage, info: info, goal: page?.goal, quota: page?.quota, issue: statusError ?? "",
                               contextReading: page?.metrics?.context)
            }.navigationTitle("会话详情").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { details = false } }
                .task {
                    do { info = try await relay.call(Command(op: "info", agent: session.agent, id: session.id), as: NativeInfo.self) }
                    catch { statusError = error.localizedDescription }
                }
        }.presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
    }

    // MARK: data

    private func selectPage(_ cursor: Int?) {
        page = nil
        before = cursor
        historyError = nil
        olderError = nil
    }

    /// 下滑接近顶部时无缝向前拼接更早的消息，同时锚定当前阅读位置避免跳屏。
    private func loadOlder(proxy: ScrollViewProxy) async {
        guard !loadingOlder, let current = page, current.start > 0 else { return }
        guard Date().timeIntervalSince(lastAutoOlderAt) > 0.6 else { return }
        loadingOlder = true; olderError = nil; lastAutoOlderAt = Date()
        defer { loadingOlder = false }
        var command = Command(op: "history", agent: session.agent, id: session.id)
        command.before = current.start
        do {
            let older = try await relay.call(command, as: History.self)
            guard !Task.isCancelled, !older.items.isEmpty else { return }
            let anchorIndex = current.start
            // Combine older + current into one continuous slice; cap at 1,200 events to keep mobile memory smooth.
            let combined = older.items + current.items
            let maxWindow = 1200
            let trimmed: [Event]
            let nextBefore: Int?
            if combined.count > maxWindow {
                trimmed = Array(combined.prefix(maxWindow))
                nextBefore = older.start + trimmed.count
            } else {
                trimmed = combined
                nextBefore = before
            }
            let merged = History(
                revision: current.revision,
                items: trimmed,
                total: max(current.total, older.total),
                start: older.start,
                usage: current.usage,
                goal: current.goal,
                quota: current.quota,
                todos: current.todos,
                metrics: current.metrics
            )
            isPrepending = true
            before = nextBefore
            planRevision += 1
            page = merged
            let anchorID = "block-\(anchorIndex)"
            proxy.scrollTo(anchorID, anchor: .top)
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(70))
                proxy.scrollTo(anchorID, anchor: .top)
                try? await Task.sleep(for: .milliseconds(120))
                isPrepending = false
            }
        } catch {
            if !Task.isCancelled { olderError = error.localizedDescription }
        }
    }

    /// 浏览更早窗口时，上滑到底部自动向后翻页，直到无缝接回最新消息。
    private func loadNewer(proxy: ScrollViewProxy) async {
        guard !loadingNewer, let current = page, let curBefore = before else { return }
        guard Date().timeIntervalSince(lastAutoNewerAt) > 0.6 else { return }
        loadingNewer = true; lastAutoNewerAt = Date()
        defer { loadingNewer = false }
        let step = 300
        let nextCursor: Int? = (curBefore + step >= current.total) ? nil : (curBefore + step)
        var command = Command(op: "history", agent: session.agent, id: session.id)
        command.before = nextCursor
        do {
            let newer = try await relay.call(command, as: History.self)
            guard !Task.isCancelled else { return }
            let overlap = max(0, (current.start + current.items.count) - newer.start)
            let tail = overlap < newer.items.count ? Array(newer.items.dropFirst(overlap)) : []
            let combined = current.items + tail
            let maxWindow = 1200
            let dropHead = max(0, combined.count - maxWindow)
            let finalItems = dropHead > 0 ? Array(combined.dropFirst(dropHead)) : combined
            let finalStart = current.start + dropHead
            let merged = History(
                revision: newer.revision ?? current.revision,
                items: finalItems,
                total: max(current.total, newer.total),
                start: finalStart,
                usage: newer.usage ?? current.usage,
                goal: newer.goal ?? current.goal,
                quota: newer.quota ?? current.quota,
                todos: newer.todos ?? current.todos,
                metrics: newer.metrics ?? current.metrics
            )
            before = nextCursor
            planRevision += 1
            page = merged
            if nextCursor == nil {
                proxy.scrollTo("end", anchor: .bottom)
            }
        } catch {
            if !Task.isCancelled { delivery = Delivery(text: error.localizedDescription, error: true) }
        }
    }

    /// 已在底部时继续上拉，立刻强制刷新最新消息与运行态（带轻触觉反馈）。
    private func refreshLatest(proxy: ScrollViewProxy) async {
        guard !refreshingLatest, before == nil else { return }
        guard Date().timeIntervalSince(lastAutoNewerAt) > 1.0 else { return }
        refreshingLatest = true; lastAutoNewerAt = Date()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        defer { refreshingLatest = false }
        async let state: Void = refreshOwner()
        await refreshPage(force: true)
        await state
        if following { proxy.scrollTo("end", anchor: .bottom) }
    }

    private func refreshPage(force: Bool = false) async {
        let cursor = before
        var command = Command(op: "history", agent: session.agent, id: session.id)
        command.before = cursor
        if cursor == nil && !force { command.after = page?.revision }
        do {
            let result = try await relay.call(command, as: History.self)
            guard !Task.isCancelled, before == cursor else { return }
            let finalPage: History
            // Preserve earlier messages that the reader already scrolled up to load!
            if cursor == nil, let existing = page, existing.start < result.start {
                let keepCount = min(existing.items.count, result.start - existing.start)
                let combined = Array(existing.items.prefix(keepCount)) + result.items
                finalPage = History(
                    revision: result.revision, items: combined, total: result.total, start: existing.start,
                    usage: result.usage, goal: result.goal, quota: result.quota, todos: result.todos, metrics: result.metrics
                )
            } else {
                finalPage = result
            }
            if page?.items != finalPage.items || page?.start != finalPage.start { planRevision += 1 }
            page = finalPage
            historyError = nil
            if !pending.isEmpty {
                let recorded = Set(result.items.filter { $0.kind == "user" }.suffix(6).map { $0.displayText.trimmingCharacters(in: .whitespacesAndNewlines) })
                pending.removeAll { recorded.contains($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            }
        } catch { if !Task.isCancelled { historyError = error.localizedDescription } }
    }

    private func mutateQueue(_ item: QueuedMessage, action: String, text: String = "") async {
        var command = Command(op: "updateQueue", agent: session.agent, id: session.id, text: text)
        command.itemId = item.id
        command.queueAction = action
        do {
            _ = try await relay.call(command, as: Receipt.self)
            delivery = Delivery(text: action == "remove" ? "已删除排队消息" : action == "steer" ? "已转为引导当前轮" : "已更新排队消息", error: false)
            await refreshOwner()
        } catch {
            delivery = Delivery(text: error.localizedDescription, error: true)
        }
    }

    private func refreshOwner() async {
        do {
            let result = try await relay.call(Command(op: "status", agent: session.agent, id: session.id), as: Owner.self)
            guard !Task.isCancelled else { return }
            owner = result
            statusError = nil
        } catch {
            if !Task.isCancelled {
                if owner?.connected != true { owner = nil }
                statusError = error.localizedDescription
            }
        }
    }

    private var canSubmit: Bool {
        phase == .active && owner?.connected == true && !submitting && before == nil
            && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || photo != nil) && !loadingImage && draft.utf8.count <= 60000
    }
    private var selectedModel: ModelChoice? { info?.models.first { $0.id == modelID } }
    private var currentModel: ModelChoice? {
        selectedModel ?? info?.models.first { $0.model == info?.model && (info?.provider == nil || $0.provider == info?.provider) }
            ?? info?.models.first { $0.isDefault == true }
    }
    private var modelLabel: String {
        [currentModel?.label ?? info?.model ?? "模型", (selectedModel == nil ? info?.effort : effort).flatMap { Self.optionLabel($0) }]
            .compactMap { $0 }.joined(separator: " · ")
    }
    static func optionLabel(_ raw: String) -> String? {
        guard !raw.isEmpty else { return nil }
        return ["off": "关闭", "none": "关闭", "minimal": "最小", "low": "低", "medium": "中", "high": "高", "xhigh": "极高",
                "max": "最高", "ultra": "超高", "priority": "快速", "fast": "快速", "ultrafast": "超快", "__standard": "标准"][raw] ?? raw
    }

    // MARK: composer

    private var composer: some View {
        VStack(spacing: 0) {
            if let delivery {
                HStack(spacing: 6) {
                    Image(systemName: delivery.error ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(delivery.error ? Color.orange : Color.green)
                    Text(delivery.text).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    Spacer(minLength: 4)
                    Button { self.delivery = nil } label: { Image(systemName: "xmark") }.accessibilityLabel("关闭提示")
                        .font(.caption).foregroundStyle(.tertiary)
                }.padding(.horizontal, 16).padding(.bottom, 6)
            }
            if before != nil {
                Button { selectPage(nil) } label: { Label("回到最新消息", systemImage: "arrow.down").font(.footnote) }
                    .padding(.bottom, 6)
            }
            if owner?.connected == true {
                VStack(alignment: .leading, spacing: 6) {
                    if owner?.running == true {
                        HStack(spacing: 5) {
                            ProgressView().controlSize(.mini)
                            Text("正在回复 · 现在发送会引导当前轮").font(.caption2).foregroundStyle(.secondary)
                        }.padding(.horizontal, 4)
                    }
                    if photo != nil {
                        HStack(spacing: 6) {
                            Image(systemName: "photo").foregroundStyle(.secondary)
                            Text("已选 1 张图片").font(.caption)
                            Spacer()
                            Button("移除") { picked = nil; photo = nil }.font(.caption)
                        }.padding(.horizontal, 4)
                    }
                    TextField(owner?.running == true ? "补充或纠正当前轮…" : "给 " + session.agent + " 发消息",
                              text: $draft, axis: .vertical)
                        .lineLimit(1...6).focused($editing).padding(.horizontal, 4).padding(.top, 2)
                    HStack(spacing: 6) {
                        PhotosPicker(selection: $picked, matching: .images) {
                            Image(systemName: "plus").font(.system(size: 15, weight: .medium))
                                .frame(width: 34, height: 34).background(Color.primary.opacity(0.06), in: Circle())
                        }.accessibilityLabel("添加图片").disabled(submitting)
                        Button { settings = true } label: {
                            HStack(spacing: 4) {
                                Text(verbatim: modelLabel).lineLimit(1)
                                Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold))
                            }.font(.caption).padding(.horizontal, 10).frame(height: 30)
                                .background(Color.primary.opacity(0.06), in: Capsule())
                        }.buttonStyle(.plain).foregroundStyle(.secondary)
                            .accessibilityLabel("下一轮模型设置，" + modelLabel).disabled(submitting || owner?.running == true)
                        Spacer(minLength: 0)
                        if owner?.running == true {
                            Button { stop() } label: {
                                Group {
                                    if stopping { ProgressView().controlSize(.small) }
                                    else { Image(systemName: "stop.fill").font(.system(size: 11)) }
                                }.frame(width: 34, height: 34)
                                    // The main action while a reply runs and nothing is typed: solid accent.
                                    .foregroundStyle(stopPrimary ? (scheme == .dark ? Color(red: 0.06, green: 0.08, blue: 0.14) : .white) : Color.primary)
                                    .background { if stopPrimary { Circle().fill(Theme.accent(scheme)) } }
                                    .overlay { if !stopPrimary { Circle().strokeBorder(Theme.borderStrong(scheme), lineWidth: 1) } }
                            }.buttonStyle(.plain).disabled(stopping).accessibilityLabel("停止当前轮")
                        }
                        if owner?.running == true && session.agent == "DeepSeek Harness" {
                            Button { submit("send") } label: {
                                Image(systemName: "text.append").font(.system(size: 14))
                                    .frame(width: 34, height: 34).background(Color.primary.opacity(0.06), in: Circle())
                            }.buttonStyle(.plain).foregroundStyle(.secondary)
                                .accessibilityLabel("排到下一轮").disabled(!canSubmit)
                        }
                        let steer = owner?.running == true
                        // Claude Code / Antigravity run one turn at a time through their CLIs: no steering.
                        let cli = ["Claude Code", "Antigravity"].contains(session.agent)
                        let enabled = canSubmit && !(steer && session.agent == "Codex" && owner?.turn == nil) && !(steer && cli)
                        Button { submit(steer ? "steer" : "send") } label: {
                            Group {
                                if submitting { ProgressView().controlSize(.small).tint(DeskInk.paper(scheme)) }
                                else { Image(systemName: steer ? "arrow.turn.down.right" : "arrow.up").font(.body.weight(.semibold)) }
                            }.foregroundStyle(DeskInk.paper(scheme))
                                .frame(width: 34, height: 34)
                                .background(enabled ? Color.primary : Color.primary.opacity(0.3), in: Circle())
                        }.buttonStyle(.plain).disabled(!enabled).accessibilityLabel(steer ? "引导当前轮" : "发送消息")
                    }
                }.padding(.horizontal, 10).padding(.top, 8).padding(.bottom, 6)
                 .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 18))
                 .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(Color.primary.opacity(0.12)) }
                 .shadow(color: .black.opacity(0.07), radius: 6, y: 2)
                if draft.utf8.count > 60000 { Text("消息超过 60 KB").font(.caption).foregroundStyle(.red) }
            } else {
                HStack(spacing: 7) {
                    Image(systemName: statusError == nil ? "eye" : "bolt.horizontal.circle").foregroundStyle(.secondary)
                    Text(statusError ?? owner?.detail ?? "正在连接…").font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                    Spacer(minLength: 0)
                }.padding(.horizontal, 14).padding(.vertical, 11)
                    .frame(maxWidth: .infinity)
                    .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 14))
            }
            if let metrics = page?.metrics {
                ConversationStatusBar(metrics: metrics, loading: false)
            }
        }.task(id: picked) { await loadPickedImage() }
        .sheet(isPresented: $settings) { settingsSheet }
        .padding(.horizontal, 12).padding(.top, 6).background(DeskInk.paper(scheme))
    }

    private var settingsSheet: some View {
        NavigationStack {
            Form {
                if let info {
                    Section {
                        HStack(spacing: 10) {
                            AgentMark(agent: session.agent, size: 26)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(currentModel?.label ?? info.model ?? "模型").font(.headline)
                                Text(modelID.isEmpty && effort.isEmpty && tier.isEmpty ? "沿用会话当前的原生设置" : "已调整，仅对下一条消息生效")
                                    .font(.caption).foregroundStyle(modelID.isEmpty && effort.isEmpty && tier.isEmpty ? Color.secondary : DeskInk.jade)
                            }
                        }
                    }
                    if let m = currentModel {
                        if !m.efforts.isEmpty {
                            Section("思考强度") {
                                Picker("思考强度", selection: Binding(get: { effort }, set: { if modelID.isEmpty { modelID = m.id }; effort = $0 })) {
                                    Text("默认").tag("")
                                    ForEach(m.efforts, id: \.self) { Text(Self.optionLabel($0) ?? $0).tag($0) }
                                }.pickerStyle(.segmented).labelsHidden()
                            }
                        }
                        if !m.tiers.isEmpty {
                            Section("速度") {
                                Picker("速度", selection: Binding(get: { tier }, set: { if modelID.isEmpty { modelID = m.id }; tier = $0 })) {
                                    Text("沿用").tag("")
                                    Text("标准").tag("__standard")
                                    ForEach(m.tiers, id: \.self) { Text(Self.optionLabel($0) ?? $0).tag($0) }
                                }.pickerStyle(.segmented).labelsHidden()
                            }
                        }
                    }
                    Section("模型") {
                        ForEach(info.models) { model in
                            let native = model.model == info.model && (info.provider == nil || model.provider == info.provider)
                            let chosen = modelID.isEmpty ? native : modelID == model.id
                            Button {
                                modelID = native ? "" : model.id; effort = ""; tier = ""
                            } label: {
                                HStack(spacing: 10) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(model.label).foregroundStyle(.primary)
                                            if native {
                                                Text("当前").font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                                                    .padding(.horizontal, 5).padding(.vertical, 1)
                                                    .background(Color.primary.opacity(0.07), in: Capsule())
                                            }
                                        }
                                        if let provider = model.provider {
                                            Text(provider).font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                    Spacer()
                                    if chosen { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(DeskInk.jade) }
                                }.contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        }
                    }
                    if !(modelID.isEmpty && effort.isEmpty && tier.isEmpty) {
                        Section { Button("恢复原生设置", role: .destructive) { modelID = ""; effort = ""; tier = "" } }
                    }
                } else { ProgressView() }
            }.navigationTitle("下一轮设置").navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("完成") { settings = false }.fontWeight(.semibold) }
                .task {
                    do { info = try await relay.call(Command(op: "info", agent: session.agent, id: session.id), as: NativeInfo.self) }
                    catch { delivery = Delivery(text: error.localizedDescription, error: true); settings = false }
                }
        }.presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
    }

    private func loadPickedImage() async {
        guard let picked else { return }
        loadingImage = true
        defer { if self.picked == picked { loadingImage = false } }
        do {
            guard let data = try await picked.loadTransferable(type: Data.self),
                  let source = CGImageSourceCreateWithData(data as CFData, nil), let uti = CGImageSourceGetType(source) else {
                throw RelayError("无法读取选中的照片")
            }
            let mime = UTType(uti as String)?.preferredMIMEType ?? ""
            let image: PhoneImage
            if data.count <= 5 * 1024 * 1024 && ["image/png", "image/jpeg", "image/gif", "image/webp"].contains(mime) {
                image = PhoneImage(name: "图片", mediaType: mime, data: data.base64EncodedString())
            } else {
                let options = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                               kCGImageSourceThumbnailMaxPixelSize: 2048] as CFDictionary
                let output = NSMutableData()
                guard let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options),
                      let dest = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil)
                else { throw RelayError("无法转换照片") }
                CGImageDestinationAddImage(dest, thumb, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
                guard CGImageDestinationFinalize(dest), output.length <= 5 * 1024 * 1024 else { throw RelayError("照片编码后仍超过 5 MiB") }
                image = PhoneImage(name: "照片.jpg", mediaType: "image/jpeg", data: (output as Data).base64EncodedString())
            }
            if !Task.isCancelled { photo = image }
        } catch { if !Task.isCancelled { delivery = Delivery(text: error.localizedDescription, error: true); photo = nil } }
    }

    private func stop() {
        guard !stopping else { return }
        stopping = true
        Task {
            defer { stopping = false; revision += 1 }
            do {
                var command = Command(op: "interrupt", agent: session.agent, id: session.id)
                command.expectedTurnId = owner?.turn
                _ = try await relay.call(command, as: Receipt.self)
                delivery = Delivery(text: "已请求停止当前轮", error: false)
            } catch { delivery = Delivery(text: error.localizedDescription, error: true) }
        }
    }

    private func submit(_ op: String) {
        guard canSubmit else { return }
        let text = draft
        var command = Command(op: op, agent: session.agent, id: session.id, text: text,
                              expectedTurnId: op == "steer" ? owner?.turn : nil)
        if let photo { command.images = [photo] }
        if op == "send", owner?.running != true, let m = info?.models.first(where: { $0.id == modelID }) {
            var o = ["model": m.model]; o["provider"] = m.provider
            if !effort.isEmpty { o["effort"] = effort }; if !tier.isEmpty { o["serviceTier"] = tier }
            command.options = o
        }
        submitting = true
        delivery = nil
        editing = false
        Task {
            defer { submitting = false; revision += 1 }
            do {
                let receipt = try await relay.call(command, as: Receipt.self)
                guard receipt.accepted else { throw RelayError("原生服务未确认") }
                if draft == text { draft = "" }; photo = nil; picked = nil
                if command.options != nil { modelID = ""; effort = ""; tier = "" }
                delivery = op == "send" ? nil : Delivery(text: op == "steer" ? "已送达当前轮" : "已加入队列", error: false)
                before = nil
                following = true
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    pending.append(text)
                    Task { try? await Task.sleep(for: .seconds(120)); pending.removeAll { $0 == text } }
                }
                scrollToBottomToken += 1
            } catch {
                delivery = Delivery(text: error.localizedDescription + "。请先核对聊天记录，再决定是否重发。", error: true)
            }
        }
    }
}
