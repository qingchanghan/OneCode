import SwiftUI

struct WorkspaceView: View {
    @StateObject private var store = Desk()
    @AppStorage("library.mode") private var order = BrowseOrder(.machine)
    @AppStorage("library.grouped") private var grouped = false
    @AppStorage("library.lastConversation") private var lastConversation = ""
    @Environment(\.colorScheme) private var scheme
    @FocusState private var searching: Bool
    @State private var creating = false
    @State private var adding = false
    @State private var pairing = false
    @State private var sidebar = true
    @State private var alias = ""

    @State private var showChanges = false
    @State private var expandedChanges = false
    @State private var searchOpen = false
    @State private var openAgents = Set<String>()
    @State private var fullAgentLists = Set<String>()
    @State private var hiddenHosts = Set<String>()
    @State private var moreRecent = false
    @AppStorage("library.pinnedKeys") private var pinData = Data()
    @State private var trail = [String]()
    @State private var cursor = -1
    @State private var hovered: String?
    @State private var prefetching: Task<Void, Never>?
    private var pins: [String] { (try? JSONDecoder().decode([String].self, from: pinData)) ?? [] }

    var body: some View {
        HSplitView {
            if sidebar { navigation.frame(minWidth: 254, idealWidth: 300, maxWidth: 370).ignoresSafeArea(.container, edges: .top) }
            GeometryReader { geometry in
                let overlay = geometry.size.width < 770 || expandedChanges
                HSplitView {
                    VStack(spacing: 0) {
                        if let session = store.selected {
                            Conversation(session: session, sidebarVisible: sidebar, toggleSidebar: { sidebar.toggle() },
                                         toggleChanges: { showChanges.toggle(); expandedChanges = false }).id(session.key)
                        } else {
                            WorkspaceHeader(sidebarVisible: sidebar, toggleSidebar: { sidebar.toggle() }) { EmptyView() }
                            Spacer()
                            if store.loading { ProgressView("正在读取会话") }
                            else { Label("选择会话", systemImage: "bubble.left.and.bubble.right").foregroundStyle(.secondary) }
                            Spacer()
                        }
                    }.frame(minWidth: 350, maxWidth: .infinity, maxHeight: .infinity)
                        .ignoresSafeArea(.container, edges: .top)
                    if showChanges && !overlay, let session = store.selected {
                        changes(session).frame(minWidth: 320, idealWidth: geometry.size.width * 0.46)
                    }
                }.overlay {
                    if showChanges && overlay, let session = store.selected { changes(session, reserveControls: !sidebar) }
                }
            }.frame(minWidth: 440, maxWidth: .infinity, maxHeight: .infinity)
                .background(DeskInk.paper(scheme)).ignoresSafeArea(.container, edges: .top)
        }.frame(minWidth: 720, minHeight: 510)
        .ignoresSafeArea(.container, edges: .top)
        .background {
            VStack {
                Button("搜索会话") { sidebar = true; searchOpen = true; searching = true }.keyboardShortcut("f")
                Button("新建会话") { creating = true }.keyboardShortcut("n", modifiers: [.command, .shift])
            }.hidden()
        }
        .task {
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
        .onChange(of: store.selected?.key) { key in
            guard let key else { return }
            if let session = store.selected {
                hiddenHosts.remove(session.host)
                openAgents.insert(agentKey(session.host, session.agent))
            }
            lastConversation = key
            if trail.indices.contains(cursor), trail[cursor] == key { return }
            trail = Array(trail.prefix(cursor+1)) + [key]; cursor = trail.count-1
        }
        .alert("原生会话", isPresented: Binding(get: { store.creationNotice != nil }, set: { if !$0 { store.creationNotice = nil } })) {
            Button("知道了") { store.creationNotice = nil }
        } message: { Text(store.creationNotice ?? "") }
        .sheet(isPresented: $creating) { NewConversation(store: store) }
        .sheet(isPresented: $pairing) { MacPairingView() }
        .sheet(isPresented: $adding) {
            VStack(alignment: .leading, spacing: 16) {
                Label("连接 SSH 开发机", systemImage: "server.rack").font(.title3.weight(.semibold))
                TextField("SSH 主机别名", text: $alias)
                HStack { Spacer(); Button("取消") { adding = false }; Button("连接") {
                    store.add(alias); adding = false; alias = ""; Task { await store.refresh() }
                }.disabled(alias.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty).keyboardShortcut(.defaultAction) }
            }.padding(24).frame(width: 380)
        }
    }

    private func navigate(_ direction: Int) {
        var i = cursor + direction
        while trail.indices.contains(i) {
            if let session = store.sessions.first(where: { $0.key == trail[i] }) {
                cursor = i; store.selected = session; return
            }
            i += direction
        }
    }

    private struct Entry: Identifiable {
        let section: String
        let session: Session
        var id: String { section + "\u{1e}" + session.key }
    }
    private func sectionRows<S: Sequence>(_ sessions: S, _ section: String, indent: CGFloat = 0) -> some View where S.Element == Session {
        ForEach(sessions.map { Entry(section:section,session:$0) }) { entry in row(entry.session, indent:indent) }
    }

    private func changes(_ session: Session, reserveControls: Bool = false) -> some View {
        ChangesPane(session: session, maximized: $expandedChanges, reserveControls: reserveControls,
                    close: { showChanges = false; expandedChanges = false })
            .id(session.key).ignoresSafeArea(.container, edges: .top)
    }

    private var navigation: some View {
        VStack(spacing: 0) {
            SidebarTitlebar(hide: { sidebar = false }, back: { navigate(-1) }, forward: { navigate(1) },
                            canBack: cursor > 0, canForward: cursor >= 0 && cursor+1 < trail.count)
            HStack(spacing: 0) {
                VStack(spacing: 7) {
                    rail("house", "会话", !grouped) { grouped = false }
                    rail("square.grid.2x2", "分组浏览", grouped) { grouped = true }
                    Divider().padding(.horizontal, 7)
                    rail("point.3.connected.trianglepath.dotted", "查看变更", showChanges) {
                        guard store.selected != nil else { return }
                        showChanges.toggle(); expandedChanges = false
                    }
                    Spacer()
                    rail("server.rack", "连接 SSH 主机") { adding = true }
                    rail("iphone", "手机连接") { pairing = true }
                }.padding(.vertical, 8).frame(width: 42)
                Divider()
                VStack(alignment: .leading, spacing: 0) {
                    HStack {
                        Text(grouped ? "分组浏览" : "会话").font(.system(size: 17, weight: .semibold))
                        Spacer()
                        Button { searchOpen.toggle(); if searchOpen { searching = true } else { store.search = "" } }
                            label: { Image(systemName: "magnifyingglass") }.buttonStyle(ChromeIconStyle()).help("搜索会话 (⌘F)")
                    }.padding(.leading, 12).padding(.trailing, 5).frame(height: 35)
                    Button { creating = true } label: {
                        Label("新聊天", systemImage: "square.and.pencil").frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 10).frame(height: 32).contentShape(Rectangle())
                    }.buttonStyle(.plain).padding(.horizontal, 3)
                    if searchOpen {
                        TextField("搜索会话",text:$store.search).textFieldStyle(.roundedBorder)
                            .focused($searching).padding(.horizontal,8).padding(.vertical,5)
                    }
                    if grouped { BrowseTabs(order:$order).padding(.horizontal,6).padding(.vertical,5) }
                    ScrollView {
                        LazyVStack(alignment:.leading,spacing:2) {
                            if grouped {
                                let groups = LibraryGroup.make(store.sessions, order: order, search: store.search, host: { $0.machine })
                                LibraryGroups(groups: groups, order: order, searching: !store.search.isEmpty, machine: { $0.machine },
                                              selected: { $0.key == store.selected?.key }, open: { store.selected = $0 },
                                              pinTitle: { pins.contains($0.key) ? "取消置顶" : "置顶会话" }, togglePin: togglePin)
                            } else if !store.search.isEmpty {
                                let matches = store.sessions.filter { $0.matches(store.search, host:$0.machine) }
                                heading("搜索结果 · "+String(matches.count))
                                sectionRows(matches,"search")
                            } else {
                                let pinned = pins.compactMap { key in store.sessions.first { $0.key == key } }
                                if !pinned.isEmpty {
                                    heading("置顶")
                                    sectionRows(pinned,"pinned")
                                }
                                heading("连接")
                                let hosts = Dictionary(grouping: store.sessions, by: \.host)
                                ForEach(store.hosts, id: \.self) { host in
                                    connection(host, sessions: hosts[host] ?? [])
                                }
                                heading("最近")
                                sectionRows(store.sessions.prefix(moreRecent ? store.sessions.count : 8),"recent")
                                if store.sessions.count > 8 { more(moreRecent) { moreRecent.toggle() } }
                            }
                            if !store.warnings.isEmpty { Text(store.warnings.joined(separator:"\n")).font(.caption).foregroundStyle(.orange).textSelection(.enabled) }
                        }.padding(.horizontal, 8).padding(.bottom, 12)
                    }
                    HStack {
                        Text("\(store.online.count) 台在线").font(.caption).foregroundStyle(.secondary)
                        Spacer()
                        Button { Task { await store.refresh() } } label: { Image(systemName:"arrow.clockwise") }
                            .buttonStyle(ChromeIconStyle()).help("刷新会话")
                    }.padding(.horizontal,10).frame(height:30)
                }
            }
        }.background(DeskInk.shelf(scheme))
    }

    private func agentKey(_ host: String, _ agent: String) -> String { host + "\u{1f}" + agent }

    @ViewBuilder private func connection(_ host: String, sessions: [Session]) -> some View {
        let visible = !hiddenHosts.contains(host)
        Button {
            if visible { hiddenHosts.insert(host) } else { hiddenHosts.remove(host) }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: host == "local" ? "laptopcomputer" : "globe").frame(width: 16)
                Text(host == "local" ? "本机" : host).lineLimit(1)
                Spacer()
                if store.online.contains(host) { Circle().fill(Color.green.opacity(0.72)).frame(width: 5, height: 5) }
                Image(systemName: visible ? "chevron.down" : "chevron.right").font(.system(size: 8))
            }.font(.system(size: 12, weight: .medium)).padding(.horizontal, 6)
                .frame(height: 28).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityValue(visible ? "已展开" : "已收起")
        if visible {
            let groups = Dictionary(grouping: sessions, by: \.agent)
            let names = Session.supportedAgents.filter { groups[$0] != nil }
                + groups.keys.filter { !Session.supportedAgents.contains($0) }.sorted()
            ForEach(names, id: \.self) { agent in
                if let items = groups[agent] { agentSection(host: host, agent: agent, sessions: items) }
            }
        }
    }

    @ViewBuilder private func agentSection(host: String, agent: String, sessions: [Session]) -> some View {
        let key = agentKey(host, agent)
        let open = openAgents.contains(key)
        Button {
            if open { openAgents.remove(key) } else { openAgents.insert(key) }
        } label: {
            HStack(spacing: 6) {
                AgentMark(agent: agent, size: 16)
                Text(verbatim: agent).lineLimit(1)
                Spacer(minLength: 3)
                Text(sessions.count.formatted()).monospacedDigit().foregroundStyle(.secondary)
                Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 8)).foregroundStyle(.secondary)
            }.font(.system(size: 12)).padding(.leading, 20).padding(.trailing, 6)
                .frame(height: 26).contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityLabel(agent)
            .accessibilityValue("\(sessions.count) 个会话，" + (open ? "已展开" : "已收起"))
        if open {
            let full = fullAgentLists.contains(key)
            let prefix = sessions.prefix(full ? sessions.count : 5)
            sectionRows(prefix, key, indent: 28)
            if !full, let selected = store.selected, selected.host == host, selected.agent == agent,
               !prefix.contains(where: { $0.key == selected.key }), sessions.contains(where: { $0.key == selected.key }) {
                sectionRows([selected], key, indent: 28)
            }
            if sessions.count > 5 {
                more(full) {
                    if full { fullAgentLists.remove(key) } else { fullAgentLists.insert(key) }
                }.padding(.leading, 16)
            }
        }
    }

    private func togglePin(_ session: Session) {
        var next = pins.filter { $0 != session.key }
        if next.count == pins.count { next.insert(session.key, at: 0) }
        if let data = try? JSONEncoder().encode(next) { pinData = data }
    }
    private func heading(_ title: String) -> some View {
        Text(title).font(.system(size:11,weight:.medium)).foregroundStyle(.secondary).padding(.leading,6).padding(.top,14).padding(.bottom,4)
    }
    private func more(_ expanded: Bool,_ action: @escaping () -> Void) -> some View {
        Button(expanded ? "收起" : "展开显示",action:action).buttonStyle(.plain).font(.caption).foregroundStyle(.secondary).padding(.leading,18).padding(.vertical,4)
    }
    private func rail(_ symbol:String,_ label:String,_ active:Bool = false,_ action:@escaping () -> Void) -> some View {
        Button(action:action) { Image(systemName:symbol).frame(width:31,height:31)
                .background(Color.primary.opacity(active ? 0.095 : 0), in:RoundedRectangle(cornerRadius:7)) }
            .buttonStyle(.plain).foregroundStyle(active ? Color.primary : .secondary).help(label).accessibilityLabel(label)
    }
    private func row(_ session:Session, indent:CGFloat=0) -> some View {
        Button { store.selected = session } label: {
            HStack(spacing:6) {
                AgentMark(agent:session.agent,size:16)
                Text(verbatim:session.shortTitle).lineLimit(1)
                Spacer(minLength:2)
            }.font(.system(size:12)).padding(.leading,6+indent).padding(.trailing,5).frame(height:28)
             .background(Color.primary.opacity(session.key == store.selected?.key ? 0.085 : 0), in:RoundedRectangle(cornerRadius:6))
             .contentShape(Rectangle())
        }.buttonStyle(.plain).help([session.agent,session.machine,session.project,session.title].joined(separator:" · "))
         .onHover { inside in
             if inside {
                 hovered = session.key
                 prefetching?.cancel()
                 guard session.key != store.selected?.key else { return }
                 prefetching = Task {
                     try? await Task.sleep(nanoseconds: 120_000_000)
                     guard !Task.isCancelled else { return }
                     await ConversationCache.shared.prefetch(session)
                 }
             } else if hovered == session.key {
                 hovered = nil; prefetching?.cancel()
             }
         }
         .contextMenu {
             Button(pins.contains(session.key) ? "取消置顶" : "置顶会话") { togglePin(session) }
             Divider()
             Button("复制会话标题") { Clipboard.copy(session.shortTitle) }
             Button("复制会话 ID") { Clipboard.copy(session.id) }
             if !session.project.isEmpty { Button("复制项目路径") { Clipboard.copy(session.project) } }
         }
    }
}
