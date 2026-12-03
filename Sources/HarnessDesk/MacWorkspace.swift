import SwiftUI

enum SidebarMode: String, CaseIterable {
    case recent = "最近", projects = "项目", tree = "分组"
    var symbol: String {
        switch self { case .recent: return "clock"; case .projects: return "folder"; case .tree: return "list.bullet.indent" }
    }
}

struct WorkspaceView: View {
    static func hasTable(_ view: ReplyTextView) -> Bool {
        guard let storage = view.textStorage else { return false }
        var found = false
        storage.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: storage.length)) { value, _, stop in
            if (value as? NSParagraphStyle)?.textBlocks.contains(where: { $0 is NSTextTableBlock }) == true { found = true; stop.pointee = true }
        }
        return found
    }
    @StateObject private var store = Desk()
    @AppStorage("library.mode") private var order = BrowseOrder(.machine)
    @AppStorage("sidebar.mode") private var mode = SidebarMode.recent
    @AppStorage("library.lastConversation") private var lastConversation = ""
    @AppStorage("library.pinnedKeys") private var pinData = Data()
    @AppStorage("sidebar.hostFilter") private var hostFilter = ""
    @AppStorage("sidebar.agentFilter") private var agentFilter = ""
    @Environment(\.colorScheme) private var scheme
    @FocusState private var searching: Bool
    @State private var creating = false
    @State private var inheritedFrom: String? = nil
    @State private var adding = false
    @State private var pairing = false
    @AppStorage("layout.sidebar") private var sidebar = true
    @AppStorage("layout.changes") private var showChanges = false
    @State private var expandedChanges = false
    @State private var previewFile: FilePreviewTarget? = nil
    @State private var expandedPreview = false
    @State private var trail = [String]()
    @State private var switching = false
    @Environment(\.openSettings) private var openSettings
    @State private var switchQuery = ""
    @State private var cursor = -1
    private var pins: [String] { (try? JSONDecoder().decode([String].self, from: pinData)) ?? [] }

    var body: some View {
        HSplitView {
            if sidebar {
                MacSidebar(store: store, mode: $mode, order: $order, hostFilter: $hostFilter, agentFilter: $agentFilter,
                           searching: $searching, pins: pins, creating: creating,
                           newChat: { openGlobalNewChat() },
                           open: { creating = false; inheritedFrom = nil; store.selected = $0 },
                           openAndFind: { session, query in
                               creating = false; inheritedFrom = nil; store.selected = session
                               Task { @MainActor in
                                   try? await Task.sleep(nanoseconds: 250_000_000)
                                   NotificationCenter.default.post(name: .oneCodeTour, object: nil, userInfo: ["command": "find", "argument": query])
                               }
                           },
                           togglePin: togglePin, addHost: { adding = true }, pair: { pairing = true },
                           hide: { sidebar = false }, back: { navigate(-1) }, forward: { navigate(1) },
                           canBack: cursor > 0, canForward: cursor >= 0 && cursor + 1 < trail.count)
                    .frame(minWidth: 240, idealWidth: 288, maxWidth: 380).ignoresSafeArea(.container, edges: .top)
            }
            GeometryReader { geometry in
                let overlayChanges = geometry.size.width < 770 || expandedChanges
                let overlayPreview = geometry.size.width < 770 || expandedPreview
                HSplitView {
                    VStack(spacing: 0) {
                        if creating {
                            NewConversationPage(store: store, sidebarVisible: sidebar, toggleSidebar: { sidebar.toggle() },
                                                inheritedFrom: inheritedFrom,
                                                close: { creating = false; inheritedFrom = nil })
                        } else if let session = store.selected {
                            Conversation(session: session, sidebarVisible: sidebar, toggleSidebar: { sidebar.toggle() },
                                         changesVisible: showChanges,
                                         toggleChanges: {
                                             previewFile = nil; expandedPreview = false
                                             showChanges.toggle(); expandedChanges = false
                                         },
                                         openFile: { target in
                                             showChanges = false; expandedChanges = false
                                             previewFile = target; expandedPreview = false
                                         },
                                         newInProject: {
                                             openNewInProject(session)
                                         }).id(session.key)
                        } else {
                            WorkspaceHeader(sidebarVisible: sidebar, toggleSidebar: { sidebar.toggle() }) { EmptyView() }
                            Spacer()
                            if store.loading && store.sessions.isEmpty { ProgressView("正在读取会话").controlSize(.small) }
                            else { Welcome(store: store, newChat: { creating = true }, addHost: { adding = true }, pair: { pairing = true }) }
                            Spacer()
                        }
                    }.frame(minWidth: 380, maxWidth: .infinity, maxHeight: .infinity).clipped()
                        .ignoresSafeArea(.container, edges: .top)
                    if let target = previewFile, !overlayPreview && !creating, let session = store.selected {
                        filePane(session, target: target).frame(minWidth: 380, idealWidth: geometry.size.width * 0.48)
                    } else if showChanges && !overlayChanges && !creating, let session = store.selected {
                        changes(session).frame(minWidth: 320, idealWidth: geometry.size.width * 0.46)
                    }
                }.overlay {
                    if let target = previewFile, overlayPreview && !creating, let session = store.selected {
                        filePane(session, target: target, reserveControls: !sidebar)
                    } else if showChanges && overlayChanges && !creating, let session = store.selected {
                        changes(session, reserveControls: !sidebar)
                    }
                }
            }.frame(minWidth: 440, maxWidth: .infinity, maxHeight: .infinity)
                .background(DeskInk.paper(scheme)).ignoresSafeArea(.container, edges: .top)
        }.frame(minWidth: 760, minHeight: 520)
        .overlay(alignment: .top) {
            if switching {
                ZStack(alignment: .top) {
                    Color.black.opacity(0.12).ignoresSafeArea().onTapGesture { switching = false }
                    QuickSwitcher(store: store, initialQuery: switchQuery, open: { session in
                        switching = false; creating = false; store.selected = session
                    }, close: { switching = false }).padding(.top, 90)
                }.transition(.opacity)
            }
        }
        .ignoresSafeArea(.container, edges: .top)
        .background {
            VStack {
                Button("切换侧栏") { sidebar.toggle() }.keyboardShortcut("s", modifiers: [.command, .control])
                Button("新会话") { creating = true }.keyboardShortcut("n", modifiers: [.command, .shift])
            }.hidden()
        }
        .task {
            // Open the last conversation from the saved index before the live refresh lands.
            if mode == .projects { mode = .tree; order = BrowseOrder(.project) }   // the old 项目 tab
            if store.selected == nil, let saved = store.sessions.first(where: { $0.key == lastConversation }) {
                store.selected = saved
            }
            await store.refresh()
            if store.selected == nil {
                store.selected = store.sessions.first { $0.key == lastConversation } ?? store.sessions.first
            }
            // Warm the conversations most likely to be opened next, one at a time.
            let likely = pins.compactMap { key in store.sessions.first { $0.key == key } } + store.sessions.prefix(6)
            var seen = Set<String>()
            for session in likely where session.key != store.selected?.key && seen.insert(session.key).inserted {
                await ConversationCache.shared.prefetch(session, freshness: 60)
            }
        }
        .task {
            // Keep the list current while the app is open.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 45_000_000_000)
                await store.refresh()
            }
        }
        .onChange(of: creating) { _, now in RunWatcher.shared.setVisible(now ? nil : store.selected?.key) }
        .onChange(of: store.selected?.key) { _, key in
            previewFile = nil; expandedPreview = false
            RunWatcher.shared.setVisible(creating ? nil : key)
            guard let key else { return }
            lastConversation = key
            if trail.indices.contains(cursor), trail[cursor] == key { return }
            trail = Array(trail.prefix(cursor+1)) + [key]; cursor = trail.count-1
        }
        .onReceive(NotificationCenter.default.publisher(for: .oneCodeTour)) { note in
            let command = note.userInfo?["command"] as? String ?? "", argument = note.userInfo?["argument"] as? String ?? ""
            switch command {
            case "select":
                creating = false
                if let n = Int(argument), store.sessions.indices.contains(n) { store.selected = store.sessions[n] }
                else { store.selected = store.sessions.first { $0.key.contains(argument) || $0.title.contains(argument) } ?? store.selected }
            case "mode":
                let chosen = SidebarMode(rawValue: argument) ?? .recent
                if chosen == .projects { mode = .tree; order = BrowseOrder(.project) } else { mode = chosen }
            case "new": openGlobalNewChat()
            case "newInProject": if let s = store.selected { openNewInProject(s) }
            case "pair": pairing = true
            case "addHost": adding = true
            case "changes": if store.selected != nil { previewFile = nil; expandedPreview = false; showChanges.toggle(); expandedChanges = false }
            case "sidebar": sidebar = argument != "off"
            case "search": store.search = argument
            case "dismiss": creating = false; pairing = false; adding = false; previewFile = nil; expandedPreview = false
            case "focusSearch": sidebar = true; searching = true
            case "deselect": creating = false; store.selected = nil
            case "preferences": openSettings()
            case "plainCheck":
                // Tour check: how a rendered reply turns into pasted plain text.
                let sample = "## 说明\n\n见 **重点** 和 `code`，链接 [文档](https://example.com/a) 与 https://example.com/b，文件 [dots.py:538](dots.py)。\n\n| 名称 | 值 |\n|---|--:|\n| **a** | 1 |\n| b | 2 |\n\n- 第一项\n- 第二项\n  1. 子项\n- [x] 完成\n\n> 引用一段\n\n```py\nif x:\n\treturn 1\n```\n\n---\n\n结尾"
                let rendered = MarkdownAttributed.make(.init(blocks: Markdown.parse(sample.components(separatedBy: "\n")), size: 13, dark: false))
                // Copy a slice from the middle (not the whole reply) so the rebuilt Markdown is exercised.
                let slice = rendered.attributedSubstring(from: NSRange(location: 1, length: rendered.length - 1))
                try? ReplyTextView.markdown(slice).write(toFile: "/tmp/onecode-plain.txt", atomically: true, encoding: .utf8)
            case "selectReplies":
                // Tour check: select across the visible replies and copy, as a drag would.
                func find(_ view: NSView) -> [ReplyTextView] { (view as? ReplyTextView).map { [$0] } ?? view.subviews.flatMap(find) }
                if let root = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil })?.contentView,
                   let reply = find(root).first(where: { ($0.textStorage?.length ?? 0) > 200 && (argument.isEmpty || ($0.textStorage?.string.contains(argument) ?? false) || (argument == "table" && Self.hasTable($0))) }) {
                    reply.window?.makeFirstResponder(reply)
                    reply.setSelectedRange(NSRange(location: 0, length: reply.textStorage?.length ?? 0))
                    // Write to a private pasteboard so tours never clobber the user's clipboard.
                    let board = NSPasteboard(name: NSPasteboard.Name("OneCodeTour"))
                    _ = reply.writeSelection(to: board, types: [.string])
                    let copied = board.string(forType: .string) ?? ""
                    try? copied.write(toFile: "/tmp/onecode-tour-copy.txt", atomically: true, encoding: .utf8)
                    print("tour copied", copied.count)
                }
            case "quickOpen": switchQuery = ""; withAnimation(.easeOut(duration: 0.1)) { switching.toggle() }
            case "quickQuery": switchQuery = argument; switching = true
            case "step":
                let rows = store.sessions.filter { (hostFilter.isEmpty || $0.host == hostFilter) && (agentFilter.isEmpty || $0.agent == agentFilter) }
                guard !rows.isEmpty else { break }
                let current = rows.firstIndex { $0.key == store.selected?.key } ?? -1
                let next = max(0, min(rows.count - 1, current + (Int(argument) ?? 1)))
                creating = false; store.selected = rows[next]
            case "back": navigate(-1)
            case "forward": navigate(1)
            case "refresh": Task { await store.refresh() }
            case "addHostNamed": store.add(argument); Task { await store.refresh() }
            case "removeHost": store.remove(argument)
            case "openKey":
                if let session = store.sessions.first(where: { $0.key == argument }) { creating = false; store.selected = session }
            default: break
            }
        }
        .alert("原生会话", isPresented: Binding(get: { store.creationNotice != nil }, set: { if !$0 { store.creationNotice = nil } })) {
            Button("知道了") { store.creationNotice = nil }
        } message: { Text(store.creationNotice ?? "") }
        .sheet(isPresented: $pairing) { MacPairingView() }
        .sheet(isPresented: $adding) { AddHostSheet(store: store) }
    }

    private func openGlobalNewChat() {
        // Keep an unfinished draft untouched; only inherit the active session's target when starting fresh.
        let draftMsg = (UserDefaults.standard.string(forKey: "new.message") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if draftMsg.isEmpty, let sel = store.selected {
            UserDefaults.standard.set(sel.host, forKey: "new.host")
            UserDefaults.standard.set(sel.agent, forKey: "new.agent")
            if !sel.project.isEmpty { UserDefaults.standard.set(sel.project, forKey: "new.project") }
            inheritedFrom = sel.shortTitle
        } else {
            inheritedFrom = nil
        }
        creating = true
    }

    private func openNewInProject(_ session: Session) {
        UserDefaults.standard.set(session.host, forKey: "new.host")
        UserDefaults.standard.set(session.agent, forKey: "new.agent")
        UserDefaults.standard.set(session.project, forKey: "new.project")
        inheritedFrom = session.shortTitle
        creating = true
    }

    private func navigate(_ direction: Int) {
        var i = cursor + direction
        while trail.indices.contains(i) {
            if let session = store.sessions.first(where: { $0.key == trail[i] }) {
                cursor = i; creating = false; store.selected = session; return
            }
            i += direction
        }
    }

    private func changes(_ session: Session, reserveControls: Bool = false) -> some View {
        ChangesPane(session: session, maximized: $expandedChanges, reserveControls: reserveControls,
                    close: { showChanges = false; expandedChanges = false })
            .id(session.key).ignoresSafeArea(.container, edges: .top)
    }

    private func filePane(_ session: Session, target: FilePreviewTarget, reserveControls: Bool = false) -> some View {
        FilePreviewPane(host: session.host, root: session.project, agent: session.agent, target: target,
                        maximized: $expandedPreview, reserveControls: reserveControls,
                        openChanges: { previewFile = nil; expandedPreview = false; showChanges = true; expandedChanges = false },
                        selectTarget: { next in previewFile = next },
                        close: { previewFile = nil; expandedPreview = false })
            .ignoresSafeArea(.container, edges: .top)
    }

    private func togglePin(_ session: Session) {
        var next = pins.filter { $0 != session.key }
        if next.count == pins.count { next.insert(session.key, at: 0) }
        if let data = try? JSONEncoder().encode(next) { pinData = data }
    }
}

private struct AddHostSheet: View {
    @ObservedObject var store: Desk
    @Environment(\.dismiss) private var dismiss
    @State private var alias = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "server.rack").font(.system(size: 20)).foregroundStyle(.secondary)
                    .frame(width: 38, height: 38).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 2) {
                    Text("连接 SSH 开发机").font(.headline)
                    Text("使用 ~/.ssh/config 中已能免密登录的主机别名").font(.caption).foregroundStyle(.secondary)
                }
            }
            TextField("例如 devbox", text: $alias).textFieldStyle(.roundedBorder).controlSize(.large)
                .onSubmit(connect)
            Text("OneCode 通过 SSH 读取对方机器上的 Codex、DeepSeek Harness、Claude Code 与 Antigravity 会话，无需在对方安装任何服务。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("连接", action: connect).keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent)
                    .disabled(alias.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }.padding(22).frame(width: 420)
    }
    private func connect() {
        guard !alias.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        store.add(alias); dismiss(); Task { await store.refresh() }
    }
}

// MARK: - Sidebar

struct MacSidebar: View {
    @ObservedObject var store: Desk
    @Binding var mode: SidebarMode
    @Binding var order: BrowseOrder
    @Binding var hostFilter: String
    @Binding var agentFilter: String
    var searching: FocusState<Bool>.Binding
    let pins: [String]
    let creating: Bool
    let newChat: () -> Void
    let open: (Session) -> Void
    let openAndFind: (Session, String) -> Void
    let togglePin: (Session) -> Void
    let addHost: () -> Void
    let pair: () -> Void
    let hide: () -> Void
    let back: () -> Void
    let forward: () -> Void
    let canBack: Bool
    let canForward: Bool
    @Environment(\.colorScheme) private var scheme
    @Environment(\.openSettings) private var openSettings
    @ObservedObject private var runs = RunWatcher.shared
    @State private var recentLimit = 80
    @State private var collapsed = Set<String>()
    @State private var expandedProjects = Set<String>()
    @State private var hostsOpen = false
    /// Non-observed hover prefetch handle: moving the pointer across rows must not re-render the sidebar.
    private final class HoverPrefetch {
        var key: String?
        var task: Task<Void, Never>?
    }
    @State private var hoverPrefetch = HoverPrefetch()
    @State private var renaming: Session?
    @State private var drafted = Drafts.keys
    @State private var newTitle = ""
    @State private var renameIssue = ""
    @State private var runningOnly = false
    @AppStorage("new.message") private var newChatDraft = ""

    private struct GlobalSearchHit: Decodable, Identifiable {
        let host, agent, id, title, project, snippet: String
        let updated: Double
        let count: Int
        var sessionKey: String { "\(host)\u{1f}\(agent)\u{1f}\(id)" }
    }
    private struct GlobalSearchResult: Decodable {
        let hits: [GlobalSearchHit]
        let scanned: Int
    }
    @State private var bodyHits: [GlobalSearchHit] = []
    @State private var bodySearching = false
    @State private var bodySearchedQuery = ""
    @State private var bodyScanned = 0
    @State private var bodySearchTask: Task<Void, Never>? = nil

    @AppStorage("sidebar.showEmpty") private var showEmpty = false
    @AppStorage("sidebar.showHidden") private var showHidden = false
    /// Conversations hidden from OneCode's lists only; the native records are untouched.
    @AppStorage("sidebar.hidden") private var hiddenRaw = ""
    private var hidden: Set<String> { Set(hiddenRaw.split(separator: "\n").map(String.init)) }
    private func setHidden(_ session: Session, _ on: Bool) {
        var all = hidden
        if on { all.insert(session.key) } else { all.remove(session.key) }
        hiddenRaw = all.sorted().joined(separator: "\n")
        if on && store.selected?.key == session.key { store.selected = nil }
    }
    private var filtered: [Session] {
        let hour = Date().timeIntervalSince1970 * 1000 - 3_600_000
        let hidden = hidden, searching = !store.search.trimmingCharacters(in: .whitespaces).isEmpty
        return store.sessions.filter {
            (showHidden || searching || !hidden.contains($0.key) || $0.key == store.selected?.key)
            && (showEmpty || !$0.isEmpty || $0.updated > hour || $0.key == store.selected?.key)
            && (!runningOnly || runs.running.contains($0.key))
            && (hostFilter.isEmpty || $0.host == hostFilter) && (agentFilter.isEmpty || $0.agent == agentFilter)
                && $0.matches(store.search.trimmingCharacters(in: .whitespaces), host: $0.machine)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            SidebarTitlebar(hide: hide, back: back, forward: forward, canBack: canBack, canForward: canForward)
            VStack(spacing: 6) {
                Button(action: newChat) {
                    HStack(spacing: 8) {
                        Image(systemName: "square.and.pencil").font(.system(size: 13, weight: .medium))
                        Text("新会话").font(.system(size: 13, weight: .medium))
                        if !newChatDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text("草稿").font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(Theme.accent(scheme))
                                .padding(.horizontal, 5).frame(height: 17)
                                .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 4))
                        }
                        Spacer()
                        Text("⌘N").font(.system(size: 11)).foregroundStyle(.tertiary)
                    }.padding(.horizontal, 10).frame(height: 32)
                        .background(creating ? Color.primary.opacity(0.085) : .clear, in: RoundedRectangle(cornerRadius: 7))
                        .contentShape(Rectangle())
                }.buttonStyle(SidebarRowStyle())
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").font(.system(size: 12)).foregroundStyle(.secondary)
                    TextField("搜索会话", text: $store.search).textFieldStyle(.plain).font(.system(size: 13))
                        .focused(searching)
                    if !store.search.isEmpty {
                        Button { store.search = "" } label: { Image(systemName: "xmark.circle.fill") }.accessibilityLabel("清除搜索")
                            .buttonStyle(.plain).foregroundStyle(.tertiary)
                    } else {
                        Text("⇧⌘F").font(.system(size: 11)).foregroundStyle(.tertiary)
                    }
                }.padding(.horizontal, 10).frame(height: 30)
                    .background(Color.primary.opacity(scheme == .dark ? 0.08 : 0.05), in: RoundedRectangle(cornerRadius: 7))
            }.padding(.horizontal, 10).padding(.top, 2)
            HStack(spacing: 4) {
                // Two views: by time, or grouped (machine / Agent / project, in the order chosen below).
                SegmentedPills(options: [(SidebarMode.recent, "最近"), (SidebarMode.tree, "分组")],
                               selection: Binding(get: { mode == .recent ? .recent : .tree }, set: { mode = $0 }))
                filterMenu
            }.padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 4)
            if mode != .recent {
                BrowseTabs(order: $order).controlSize(.small).padding(.horizontal, 10).padding(.bottom, 4)
            }
            if !runs.running.isEmpty || runningOnly {
                HStack(spacing: 6) {
                    Button { withAnimation(Theme.spring) { runningOnly.toggle() } } label: {
                        HStack(spacing: 5) {
                            if !runs.running.isEmpty { AccentSpinner(size: 9.5, lineWidth: 1.5) }
                            else { Circle().fill(Theme.text3(scheme)).frame(width: 6, height: 6) }
                            Text("回复中").font(.system(size: 11.5, weight: .medium))
                            Text("\(runs.running.count)").font(.system(size: 11, weight: .semibold)).monospacedDigit()
                        }
                        .foregroundStyle(runningOnly ? Theme.accent(scheme) : Theme.text2(scheme))
                        .padding(.horizontal, 9).frame(height: 24)
                        .background(runningOnly ? Theme.accentSoft(scheme) : Theme.subtle(scheme), in: Capsule(style: .circular))
                        .overlay {
                            Capsule(style: .circular).strokeBorder(runningOnly ? Theme.accent(scheme).opacity(0.45) : .clear, lineWidth: 0.8)
                        }
                    }.buttonStyle(.plain).help(runningOnly ? "显示全部会话" : "只看正在回复的会话")
                    Spacer(minLength: 0)
                }.padding(.horizontal, 10).padding(.bottom, 4)
            }
            if !store.warnings.isEmpty {
                Button { hostsOpen = true } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                        Text(Self.warningSummary(store.warnings)).lineLimit(2).multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary)
                    }.font(.system(size: 11.5)).foregroundStyle(.secondary)
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .background(Color.orange.opacity(0.09), in: RoundedRectangle(cornerRadius: 8))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).padding(.horizontal, 10).padding(.bottom, 4)
                    .help(store.warnings.joined(separator: "\n"))
            }
            ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1) {
                    switch mode {
                    case .recent: recentList
                    case .projects: projectList
                    case .tree where order.levels == [.project]: projectList
                    case .tree:
                        LibraryGroups(groups: LibraryGroup.make(filtered, order: order, search: "", host: { $0.machine }),
                                      order: order, searching: !store.search.isEmpty, machine: { $0.machine },
                                      selected: { $0.key == store.selected?.key && !creating }, open: open,
                                      pinTitle: { pins.contains($0.key) ? "取消置顶" : "置顶" }, togglePin: togglePin)
                    }
                    if filtered.isEmpty && !store.loading {
                        VStack(spacing: 8) {
                            Image(systemName: store.search.isEmpty ? "tray" : "magnifyingglass").font(.system(size: 20)).foregroundStyle(.tertiary)
                            Text(runningOnly ? "当前没有正在回复的会话" : (store.search.isEmpty ? "没有会话" : "标题和项目中没有匹配「\(store.search)」"))
                                .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                            if runningOnly {
                                Button("显示全部会话") { runningOnly = false }.controlSize(.small)
                            }
                        }.frame(maxWidth: .infinity).padding(.top, 32).padding(.horizontal, 12)
                    }
                    let trimmedQuery = store.search.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmedQuery.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            if bodySearching {
                                HStack(spacing: 6) {
                                    ProgressView().controlSize(.mini)
                                    Text("正在搜索会话正文…").font(.system(size: 11.5)).foregroundStyle(.secondary)
                                }.padding(.horizontal, 10).padding(.vertical, 8)
                            } else if bodySearchedQuery != trimmedQuery {
                                Button { runBodySearch(trimmedQuery) } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: "doc.text.magnifyingglass").font(.system(size: 11.5))
                                        Text("在所有会话正文中搜索「\(trimmedQuery)」").font(.system(size: 12, weight: .medium)).lineLimit(1).truncationMode(.middle)
                                        Spacer(minLength: 0)
                                    }
                                    .foregroundStyle(Theme.accent(scheme))
                                    .padding(.horizontal, 10).padding(.vertical, 8)
                                    .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 8))
                                }.buttonStyle(.plain).padding(.top, 8)
                            } else if bodyHits.isEmpty {
                                Text("已扫描近期 \(bodyScanned) 条会话正文，未找到「\(trimmedQuery)」")
                                    .font(.system(size: 11.5)).foregroundStyle(.tertiary).padding(.horizontal, 10).padding(.top, 6)
                            } else {
                                heading("正文命中（\(bodyHits.count)）", symbol: "doc.text.magnifyingglass")
                                ForEach(bodyHits) { hit in
                                    Button {
                                        if let match = store.sessions.first(where: { $0.key == hit.sessionKey }) {
                                            openAndFind(match, trimmedQuery)
                                        }
                                    } label: {
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                AgentTile(agent: hit.agent, running: runs.running.contains(hit.sessionKey))
                                                Text(verbatim: TitleSpacing.apply(hit.title)).font(.system(size: 12.5, weight: .medium))
                                                    .foregroundStyle(Theme.text1(scheme)).lineLimit(1)
                                                Spacer(minLength: 4)
                                                Text("\(hit.count) 处").font(.system(size: 10.5)).foregroundStyle(Theme.accent(scheme)).monospacedDigit()
                                            }
                                            Text(verbatim: (hit.host == "local" ? "本机" : hit.host) + (hit.project.isEmpty ? "" : " · " + URL(fileURLWithPath: hit.project).lastPathComponent))
                                                .font(.system(size: 10.5)).foregroundStyle(Theme.text3(scheme)).lineLimit(1)
                                            Text(verbatim: hit.snippet).font(.system(size: 11)).foregroundStyle(Theme.text2(scheme))
                                                .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                                        }
                                        .padding(.horizontal, 9).padding(.vertical, 7).frame(maxWidth: .infinity, alignment: .leading)
                                        .contentShape(Rectangle())
                                    }.buttonStyle(SidebarRowStyle())
                                }
                            }
                        }.padding(.top, 4)
                    }
                }.padding(.horizontal, 8).padding(.bottom, 12)
                    .overlayScrollbars()
            }.onChange(of: store.selected?.key) { _, key in
                guard let key else { return }
                withAnimation(.easeOut(duration: 0.15)) { reader.scrollTo(key) }
            }
            // Soft fade into the footer so the bottom row never clips abruptly (Item 14).
            .overlay(alignment: .bottom) {
                LinearGradient(colors: [Theme.sidebar(scheme).opacity(0), Theme.sidebar(scheme)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 22).allowsHitTesting(false)
            }
            }
            Divider().opacity(0.6)
            footer
        }.sidebarBackdrop(scheme)
            .onReceive(NotificationCenter.default.publisher(for: Drafts.changed)) { _ in drafted = Drafts.keys }
            .onChange(of: store.search) { _, _ in
                bodySearchTask?.cancel(); bodySearching = false; bodyHits = []; bodySearchedQuery = ""
            }
            .onReceive(NotificationCenter.default.publisher(for: .oneCodeTour)) { note in
                guard note.userInfo?["command"] as? String == "renameKey",
                      let session = store.sessions.first(where: { $0.key == note.userInfo?["argument"] as? String }) else { return }
                renaming = session; newTitle = session.shortTitle
            }
            .onReceive(NotificationCenter.default.publisher(for: .oneCodeTour)) { note in
                // Tours: type a title into the open sheet and commit it.
                guard note.userInfo?["command"] as? String == "renameTo", let session = renaming else { return }
                newTitle = note.userInfo?["argument"] as? String ?? newTitle
                commitRename(session)
            }
            .sheet(item: Binding(get: { renaming.map { RenameTarget(session: $0) } }, set: { if $0 == nil { renaming = nil } })) { target in
                VStack(alignment: .leading, spacing: 12) {
                    Text("重命名会话").font(.headline)
                    Text("新标题会写回 \(target.session.agent) 的原生会话，在原生客户端和手机上同样可见。")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    TextField("标题", text: $newTitle).textFieldStyle(.roundedBorder).onSubmit { commitRename(target.session) }
                    if !renameIssue.isEmpty { Text(renameIssue).font(.caption).foregroundStyle(.orange) }
                    HStack {
                        Spacer()
                        Button("取消") { renaming = nil; renameIssue = "" }.keyboardShortcut(.cancelAction)
                        Button("重命名") { commitRename(target.session) }.keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent)
                            .disabled(newTitle.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }.padding(20).frame(width: 380)
            }
    }

    private struct RenameTarget: Identifiable { let session: Session; var id: String { session.key } }
    private func commitRename(_ session: Session) {
        Task {
            do { try await store.rename(session, to: newTitle); renaming = nil; renameIssue = "" }
            catch { renameIssue = error.localizedDescription }
        }
    }

    private func runBodySearch(_ query: String) {
        bodySearchTask?.cancel()
        bodySearching = true; bodyHits = []
        let hosts = store.hosts.flatMap { ["--host", $0] }
        bodySearchTask = Task {
            do {
                let res: GlobalSearchResult = try await Worker.call(hosts + ["search-all", query])
                if !Task.isCancelled {
                    bodyHits = res.hits; bodyScanned = res.scanned; bodySearchedQuery = query
                }
            } catch {
                if !Task.isCancelled { bodyHits = []; bodyScanned = 0; bodySearchedQuery = query }
            }
            if !Task.isCancelled { bodySearching = false }
        }
    }

    private var filterMenu: some View {
        Menu {
            Toggle("只看回复中" + (runs.running.isEmpty ? "" : "（\(runs.running.count)）"), isOn: $runningOnly)
            Divider()
            Section("机器") {
                Picker("机器", selection: $hostFilter) {
                    Text("全部机器").tag("")
                    ForEach(store.hosts, id: \.self) { Text($0 == "local" ? "本机" : $0).tag($0) }
                }.pickerStyle(.inline).labelsHidden()
            }
            Toggle("显示没有消息的会话", isOn: $showEmpty)
            Toggle("显示已隐藏的会话" + (hidden.isEmpty ? "" : "（\(hidden.count)）"), isOn: $showHidden).disabled(hidden.isEmpty && !showHidden)
            Section("Agent") {
                Picker("Agent", selection: $agentFilter) {
                    Text("全部 Agent").tag("")
                    ForEach(Session.supportedAgents, id: \.self) { Text($0).tag($0) }
                }.pickerStyle(.inline).labelsHidden()
            }
        } label: {
            Image(systemName: hostFilter.isEmpty && agentFilter.isEmpty && !runningOnly ? "line.3.horizontal.decrease" : "line.3.horizontal.decrease.circle.fill")
                .foregroundStyle(hostFilter.isEmpty && agentFilter.isEmpty && !runningOnly ? Color.secondary : Theme.ink)
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().frame(width: 26)
            .help("按机器或 Agent 筛选")
    }

    // MARK: recent

    private enum Bucket: Int, CaseIterable {
        case today, yesterday, week, month, older
        var title: String { ["今天", "昨天", "近 7 天", "近 30 天", "更早"][rawValue] }
        static func of(_ ms: Double) -> Bucket {
            let date = Date(timeIntervalSince1970: ms / 1000), cal = Calendar.current
            if cal.isDateInToday(date) { return .today }
            if cal.isDateInYesterday(date) { return .yesterday }
            let days = -date.timeIntervalSinceNow / 86400
            return days < 7 ? .week : days < 30 ? .month : .older
        }
    }

    @ViewBuilder private var recentList: some View {
        let rows = filtered
        let localOnly = markLocalOnly
        let pinned = store.search.isEmpty ? pins.compactMap { key in rows.first { $0.key == key } } : []
        if !pinned.isEmpty {
            heading("置顶", symbol: "pin")
            ForEach(pinned, id: \.key) { row($0, keyPrefix: "pin", localOnly: localOnly) }
        }
        let visible = Array(rows.prefix(recentLimit))
        let buckets = Dictionary(grouping: visible) { Bucket.of($0.updated) }
        ForEach(Bucket.allCases, id: \.self) { bucket in
            if let items = buckets[bucket] {
                heading(bucket.title)
                // In "近 7 天", suppress repeated weekday stamps on consecutive rows from the same day (Item 14).
                let stamps: [String] = {
                    var lastDay = ""
                    return items.map { session in
                        let raw = RelativeStamp.short(session.updated, grouped: true)
                        if bucket == .week {
                            if raw == lastDay { return "" }
                            lastDay = raw
                        }
                        return raw
                    }
                }()
                ForEach(Array(items.enumerated()), id: \.element.key) { idx, session in
                    row(session, localOnly: localOnly, stampOverride: stamps[idx]).transition(.opacity)
                }
                .animation(Theme.spring, value: items.map(\.key))
            }
        }
        if rows.count > recentLimit {
            Button("显示更多（还有 \(rows.count - recentLimit) 个）") { recentLimit += 120 }
                .buttonStyle(.plain).font(.system(size: 12)).foregroundStyle(.secondary).padding(.leading, 10).padding(.vertical, 8)
        }
    }

    // MARK: projects

    private struct ProjectGroup: Identifiable {
        let id: String
        let host: String
        let project: String
        let sessions: [Session]
        var name: String { project.isEmpty ? "无项目" : URL(fileURLWithPath: project).lastPathComponent }
    }

    /// "worktrees/review-mr-1180" for ".../worktrees/review-mr-1180/sglang-hilab".
    static func parentHint(_ path: String) -> String? {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count >= 2 else { return nil }
        return parts.dropLast().suffix(2).joined(separator: "/")
    }

    @ViewBuilder private var projectList: some View {
        let rows = filtered
        let localOnly = markLocalOnly
        let groups = Dictionary(grouping: rows) { $0.host + "\u{1f}" + $0.project }
            .map { ProjectGroup(id: $0.key, host: $0.value[0].host, project: $0.value[0].project, sessions: $0.value) }
            .sorted { ($0.sessions.first?.updated ?? 0) > ($1.sessions.first?.updated ?? 0) }
        let names = Dictionary(grouping: groups, by: \.name).filter { $0.value.count > 1 }.keys
        ForEach(groups) { group in
            let open = !collapsed.contains(group.id) || !store.search.isEmpty
            // Same folder name in two places (e.g. a worktree): add the parent folder so they can be told apart.
            let hint = names.contains(group.name) ? Self.parentHint(group.project) : nil
            Button {
                if collapsed.contains(group.id) { collapsed.remove(group.id) } else { collapsed.insert(group.id) }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: open ? "folder" : "folder.fill").font(.system(size: 12)).foregroundStyle(.secondary).frame(width: 16)
                    Text(verbatim: group.name).font(.system(size: 13, weight: .medium)).lineLimit(1).layoutPriority(1)
                    if let hint { Text(verbatim: hint).font(.system(size: 11)).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.head) }
                    if group.host != "local" { HostTag(host: group.host) }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }.padding(.horizontal, 8).frame(height: 28).contentShape(Rectangle())
            }.buttonStyle(SidebarRowStyle()).padding(.top, 6).help(group.project)
                .contextMenu {
                    Button("在此项目新建会话") { newChat() }
                    if !group.project.isEmpty { Button("复制项目路径") { Clipboard.copy(group.project) } }
                }
            if open {
                let all = expandedProjects.contains(group.id)
                ForEach(group.sessions.prefix(all ? group.sessions.count : 5), id: \.key) {
                    row($0, indent: 16, showsProject: false, localOnly: localOnly)
                }
                if group.sessions.count > 5 {
                    Button(all ? "收起" : "显示全部 \(group.sessions.count) 个") {
                        if all { expandedProjects.remove(group.id) } else { expandedProjects.insert(group.id) }
                    }.buttonStyle(.plain).font(.system(size: 11.5)).foregroundStyle(.secondary).padding(.leading, 40).padding(.vertical, 4)
                }
            }
        }
    }

    // MARK: rows

    private func heading(_ title: String, symbol: String? = nil) -> some View {
        HStack(spacing: Theme.Space.xs) {
            if let symbol { Image(systemName: symbol).font(.system(size: 9)) }
            Text(title).kerning(0.6)
        }.font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.text3(scheme))
            .padding(.leading, Theme.Space.m).padding(.top, Theme.Space.l).padding(.bottom, Theme.Space.xs)
    }

    /// When a single remote machine holds most conversations, mark only local Mac rows (less noise,
    /// unmistakable laptop icon); with multiple remote hosts, mark remote hosts with purple/non-status dots.
    private var markLocalOnly: Bool {
        guard store.hosts.count == 2 && store.hosts.contains("local") else { return false }
        let remote = store.sessions.filter { $0.host != "local" }.count
        return remote > store.sessions.count - remote
    }

    private static let hoverStamp: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "zh_CN"); f.dateFormat = "yyyy年M月d日 HH:mm"; return f }()

    private func row(_ session: Session, keyPrefix: String = "", indent: CGFloat = 0, showsProject: Bool = true,
                     localOnly: Bool = false, stampOverride: String? = nil) -> some View {
        let selected = session.key == store.selected?.key && !creating
        let stamp = stampOverride ?? RelativeStamp.short(session.updated, grouped: mode == .recent && showsProject)
        let timeNote = session.updated > 0 ? "更新于 " + Self.hoverStamp.string(from: Date(timeIntervalSince1970: session.updated / 1000)) : ""
        return Button { open(session) } label: {
            HStack(spacing: Theme.Space.s) {
                AgentTile(agent: session.agent, running: runs.running.contains(session.key))
                Text(verbatim: session.shortTitle).font(.system(size: 13, weight: selected ? .medium : .regular)).lineLimit(1)
                    .foregroundStyle(selected ? Theme.accent(scheme)
                                     : session.archived == true || hidden.contains(session.key) ? Theme.text3(scheme) : Theme.text1(scheme))
                Spacer(minLength: Theme.Space.xs)
                if drafted.contains(session.key) && !selected {
                    Image(systemName: "pencil.line").font(.system(size: 10)).foregroundStyle(Theme.accent(scheme)).help("有未发送的草稿")
                }
                // Machine marker in a fixed column so rows align cleanly.
                if hostFilter.isEmpty && showsProject && store.hosts.count > 1 {
                    Group {
                        if localOnly {
                            if session.host == "local" {
                                Image(systemName: "laptopcomputer").font(.system(size: 9.5))
                                    .foregroundStyle(HostDot.localTint(scheme)).help("本机").accessibilityLabel("本机")
                            }
                        } else if session.host != "local" {
                            HostDot(host: session.host)
                        }
                    }.frame(width: 12)
                }
                if runs.running.contains(session.key) {
                    // Accent spinner and label in the time column: the busiest state is the easiest to spot.
                    HStack(spacing: 4) {
                        AccentSpinner(size: 11, lineWidth: 1.6)
                        Text("回复中").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.accent(scheme))
                    }.fixedSize().help("正在回复")
                } else if !stamp.isEmpty {
                    Text(stamp)
                        .font(.system(size: 11)).foregroundStyle(Theme.text3(scheme)).monospacedDigit().fixedSize()
                }
            }.padding(.leading, Theme.Space.s + indent).padding(.trailing, Theme.Space.s).frame(height: 30)
                .background(selected ? Theme.accentSoft(scheme) : .clear, in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
                .contentShape(Rectangle())
        }.buttonStyle(SidebarRowStyle())
            .id(keyPrefix + session.key)
            .help([session.title, session.agent + " · " + session.machine, session.project, timeNote].filter { !$0.isEmpty }.joined(separator: "\n"))
            .onHover { inside in
                if inside {
                    hoverPrefetch.key = session.key
                    hoverPrefetch.task?.cancel()
                    guard session.key != store.selected?.key else { return }
                    hoverPrefetch.task = Task {
                        try? await Task.sleep(nanoseconds: 120_000_000)
                        guard !Task.isCancelled else { return }
                        await ConversationCache.shared.prefetch(session)
                    }
                } else if hoverPrefetch.key == session.key {
                    hoverPrefetch.key = nil
                    hoverPrefetch.task?.cancel()
                }
            }
            .contextMenu {
                if session.canControl && !(session.host == "local" && session.agent == "Codex") {
                    Button("重命名…") { renaming = session; newTitle = session.shortTitle }
                }
                Button(pins.contains(session.key) ? "取消置顶" : "置顶") { togglePin(session) }
                Button(hidden.contains(session.key) ? "取消隐藏" : "从列表隐藏") { setHidden(session, !hidden.contains(session.key)) }
                Divider()
                Button("复制会话标题") { Clipboard.copy(session.shortTitle) }
                Button("复制会话 ID") { Clipboard.copy(session.id) }
                if !session.project.isEmpty { Button("复制项目路径") { Clipboard.copy(session.project) } }
            }
    }

    // MARK: footer

    private var footer: some View {
        // One quiet status capsule; phone pairing and refresh live inside its menu with clear labels.
        HStack {
            Button { hostsOpen.toggle() } label: {
                HStack(spacing: 6) {
                    if store.loading {
                        AccentSpinner(size: 10, lineWidth: 1.5)
                    } else {
                        Circle().fill(store.online.isEmpty ? Theme.error(scheme) : store.online.count < store.hosts.count ? Theme.warn(scheme) : Theme.ok(scheme))
                            .frame(width: 6, height: 6)
                    }
                    Text(store.loading ? "正在同步…" : "\(store.online.count)/\(store.hosts.count) 在线")
                        .font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.text2(scheme)).monospacedDigit()
                    Image(systemName: "chevron.up").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                }.padding(.horizontal, 10).frame(height: 26)
                    .background(Theme.subtle(scheme), in: Capsule(style: .circular))
                    .overlay(Capsule(style: .circular).strokeBorder(Theme.border(scheme), lineWidth: 0.6))
                    .contentShape(Capsule(style: .circular))
            }.buttonStyle(.plain)
                .popover(isPresented: $hostsOpen, arrowEdge: .top) { hostsPanel }
            Spacer()
            Button { openSettings() } label: {
                HStack(spacing: 5) {
                    Image(systemName: "gearshape").font(.system(size: 12))
                    Text("设置").font(.system(size: 12, weight: .medium))
                }
                .foregroundStyle(Theme.text2(scheme))
                .padding(.horizontal, 8).frame(height: 26).contentShape(Rectangle())
            }.buttonStyle(SidebarRowStyle()).help("设置 (⌘,)").accessibilityLabel("设置")
        }.padding(.horizontal, 10).frame(height: 40)
    }

    /// "devbox 无法连接" rather than a raw SSH transcript.
    static func warningSummary(_ warnings: [String]) -> String {
        let hosts = warnings.compactMap { $0.components(separatedBy: " · ").first }.filter { !$0.isEmpty }
        let unique = Array(NSOrderedSet(array: hosts)) as? [String] ?? hosts
        if unique.isEmpty { return warnings.first ?? "" }
        return unique.prefix(2).joined(separator: "、") + (unique.count > 2 ? " 等 \(unique.count) 台" : "") + " 暂时无法读取，点按查看"
    }

    private var hostsPanel: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("机器").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 4)
            ForEach(store.hosts, id: \.self) { host in
                let online = store.online.contains(host)
                let count = store.sessions.filter { $0.host == host }.count
                HStack(spacing: 8) {
                    Image(systemName: host == "local" ? "laptopcomputer" : "server.rack").frame(width: 18).foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(host == "local" ? "本机" : host).font(.system(size: 13))
                        Text(online ? "在线 · \(count) 个会话" : (store.warnings.first { $0.hasPrefix(host + " · ") }?
                                .components(separatedBy: " · ").dropFirst().joined(separator: " · ") ?? "离线或无法连接"))
                            .font(.system(size: 11)).foregroundStyle(online ? Color.secondary : Color.orange).lineLimit(3)
                            .help(store.warnings.filter { $0.hasPrefix(host + " · ") }.joined(separator: "\n"))
                    }
                    Spacer()
                    Circle().fill(online ? Color.green : Color.orange).frame(width: 7, height: 7)
                    if host != "local" {
                        Button { store.remove(host) } label: { Image(systemName: "minus.circle") }.accessibilityLabel("移除 \(host)")
                            .buttonStyle(.plain).foregroundStyle(.tertiary).help("移除这台机器")
                    }
                }.padding(.horizontal, 10).frame(minHeight: 40).padding(.vertical, 2)
            }
            Divider().padding(.vertical, 4)
            Button { hostsOpen = false; Task { await store.refresh() } } label: {
                Label("刷新会话列表", systemImage: "arrow.clockwise").frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10).frame(height: 28).contentShape(Rectangle())
            }.buttonStyle(SidebarRowStyle()).disabled(store.loading)
            Button { hostsOpen = false; addHost() } label: {
                Label("连接 SSH 开发机…", systemImage: "plus").frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10).frame(height: 28).contentShape(Rectangle())
            }.buttonStyle(SidebarRowStyle())
            Button { hostsOpen = false; pair() } label: {
                Label("手机连接…", systemImage: "iphone").frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10).frame(height: 28).contentShape(Rectangle())
            }.buttonStyle(SidebarRowStyle()).padding(.bottom, 6)
        }.font(.system(size: 13)).frame(width: 280).padding(.horizontal, 4)
    }
}

/// Agent icon on a uniform 20 pt rounded tile.
struct AgentTile: View {
    let agent: String
    var running = false
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        AgentMark(agent: agent, size: 13.5)
            .frame(width: 20, height: 20)
            .background(scheme == .dark ? Color.white.opacity(0.08) : Color.white, in: RoundedRectangle(cornerRadius: 5.5, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 5.5, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.6))
    }
}

/// Machine markers: purple / plum / warm-taupe hues that never clash with green (online), red (error) or the accent.
struct HostDot: View {
    let host: String
    var body: some View {
        Circle().fill(Self.color(host)).frame(width: 6, height: 6).help(host).accessibilityLabel(host)
    }
    static func localTint(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.68, green: 0.61, blue: 0.96) : Color(red: 0.49, green: 0.40, blue: 0.85)
    }
    /// Distinct non-status colour per remote machine name.
    static func color(_ host: String) -> Color {
        let palette: [Color] = [Color(red: 0.55, green: 0.43, blue: 0.86), Color(red: 0.68, green: 0.45, blue: 0.72),
                                Color(red: 0.64, green: 0.54, blue: 0.42), Color(red: 0.48, green: 0.48, blue: 0.68)]
        let sum = host.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xffff }
        return palette[sum % palette.count]
    }
}

struct HostTag: View {
    let host: String
    var body: some View {
        Text(verbatim: host).font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
            .lineLimit(1).truncationMode(.middle).frame(maxWidth: 76)
            .padding(.horizontal, 5).padding(.vertical, 1.5)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 4))
            .fixedSize(horizontal: true, vertical: false)
    }
}

enum RelativeStamp {
    private static let clock: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()
    private static let weekday: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "zh_CN"); f.dateFormat = "EEE"; return f }()
    /// `grouped`: the row sits under a 今天 / 昨天 / 近 7 天 heading, so the day is not repeated.
    static func short(_ ms: Double, grouped: Bool = false) -> String {
        guard ms > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ms / 1000)
        let seconds = -date.timeIntervalSinceNow
        if seconds < 60 { return "刚刚" }
        if seconds < 3600 { return "\(Int(seconds / 60)) 分钟前" }
        let cal = Calendar.current
        if cal.isDateInToday(date) { return clock.string(from: date) }
        if cal.isDateInYesterday(date) { return grouped ? clock.string(from: date) : "昨天" }
        if seconds < 7 * 86400 { return grouped ? weekday.string(from: date) : "\(Int(seconds / 86400)) 天前" }
        if cal.isDate(date, equalTo: Date(), toGranularity: .year) { return date.formatted(.dateTime.month(.defaultDigits).day()) }
        return date.formatted(.dateTime.year(.twoDigits).month(.defaultDigits).day())
    }
}

/// Sidebar rows: hover highlight without the default button chrome.
struct SidebarRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Row(configuration: configuration) }
    private struct Row: View {
        let configuration: ButtonStyleConfiguration
        @State private var hovering = false
        var body: some View {
            configuration.label
                .background(Color.primary.opacity(configuration.isPressed ? 0.08 : hovering ? 0.045 : 0),
                            in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
                .onHover { hovering = $0 }
        }
    }
}


/// Shown when nothing is selected: what OneCode does and the three ways to start.
private struct Welcome: View {
    @ObservedObject var store: Desk
    let newChat: () -> Void
    let addHost: () -> Void
    let pair: () -> Void
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        VStack(spacing: 22) {
            VStack(spacing: 8) {
                HStack(spacing: -6) {
                    ForEach(Session.supportedAgents, id: \.self) { agent in
                        AgentMark(agent: agent, size: 30).padding(5)
                            .background(DeskInk.raised(scheme), in: Circle())
                            .overlay { Circle().strokeBorder(MacChrome.outline.opacity(0.6)) }
                    }
                }
                Text("一个窗口，接上所有 Agent 会话").font(.system(size: 22, weight: .semibold))
                Text("Codex、DeepSeek Harness、Claude Code 与 Antigravity 的原生会话，本机和 SSH 开发机都在左侧。")
                    .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 440)
            }
            HStack(spacing: 12) {
                card("square.and.pencil", "新会话", "选 Agent、机器和项目", "⌘N", newChat)
                card("server.rack", "连接开发机", "用 SSH 主机别名接入", nil, addHost)
                card("iphone", "手机连接", "扫码在手机上继续", nil, pair)
            }
            if !store.sessions.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("最近").font(.caption.weight(.semibold)).foregroundStyle(.secondary).padding(.leading, 4)
                    ForEach(store.sessions.prefix(4), id: \.key) { session in
                        Button { store.selected = session } label: {
                            HStack(spacing: 8) {
                                AgentMark(agent: session.agent, size: 15)
                                Text(verbatim: session.shortTitle).lineLimit(1)
                                Spacer()
                                Text(RelativeStamp.short(session.updated)).foregroundStyle(.tertiary)
                            }.font(.system(size: 13)).padding(.horizontal, 8).frame(height: 30).contentShape(Rectangle())
                        }.buttonStyle(SidebarRowStyle())
                    }
                }.frame(width: 460)
            }
        }.padding(30)
    }
    private func card(_ symbol: String, _ title: String, _ detail: String, _ shortcut: String?, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Image(systemName: symbol).font(.system(size: 17)).foregroundStyle(.secondary)
                    Spacer()
                    if let shortcut { Text(shortcut).font(.caption).foregroundStyle(.tertiary) }
                }
                Text(title).font(.system(size: 13, weight: .semibold))
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }.padding(14).frame(width: 148, alignment: .leading)
                .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
                .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(MacChrome.outline.opacity(0.7)) }
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

/// macOS-style segmented control: the chosen segment on a white (or raised) pill with a soft shadow,
/// the others transparent. Not filled with the accent, so it does not outshine the list.
struct SegmentedPills<Value: Hashable>: View {
    let options: [(Value, String)]
    @Binding var selection: Value
    @Environment(\.colorScheme) private var scheme
    @Namespace private var pill
    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.0) { value, title in
                let on = value == selection
                Button { withAnimation(Theme.quick) { selection = value } } label: {
                    Text(title).font(.system(size: 12, weight: on ? .medium : .regular))
                        .foregroundStyle(on ? Theme.text1(scheme) : Theme.text2(scheme))
                        .frame(maxWidth: .infinity).frame(height: 22)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(scheme == .dark ? Color.white.opacity(0.15) : .white)
                                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(Color.white.opacity(scheme == .dark ? 0.08 : 0), lineWidth: 0.6))
                                    .shadow(color: .black.opacity(scheme == .dark ? 0.35 : 0.08), radius: 1.5, y: 1)
                                    .matchedGeometryEffect(id: "pill", in: pill)
                            }
                        }
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(2)
        .background(Theme.subtle(scheme), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}
