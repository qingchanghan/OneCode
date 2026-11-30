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

    var body: some View {
        HSplitView {
            if sidebar { navigation.frame(minWidth: 240, idealWidth: 270, maxWidth: 340) }
            VStack(spacing: 0) {
                if let session = store.selected {
                    Conversation(session: session, toggleSidebar: { sidebar.toggle() }).id(session.key)
                } else {
                    HStack {
                        Button { sidebar.toggle() } label: { Image(systemName: "sidebar.left") }.accessibilityLabel("切换侧栏")
                        Spacer()
                    }.buttonStyle(.plain).padding()
                    Spacer()
                    if store.loading { ProgressView("正在读取会话") }
                    else { Label("选择会话", systemImage: "bubble.left.and.bubble.right").foregroundStyle(.secondary) }
                    Spacer()
                }
            }.frame(minWidth: 440, maxWidth: .infinity, maxHeight: .infinity).background(DeskInk.paper(scheme))
        }.frame(minWidth: 720, minHeight: 510).tint(DeskInk.jade)
        .background {
            VStack {
                Button("搜索会话") { sidebar = true; searching = true }.keyboardShortcut("f")
                Button("新建会话") { creating = true }.keyboardShortcut("n", modifiers: [.command, .shift])
            }.hidden()
        }
        .task {
            await store.refresh()
            if store.selected == nil {
                store.selected = store.sessions.first { $0.key == lastConversation } ?? store.sessions.first
            }
        }
        .onChange(of: store.selected?.key) { if let key = $0 { lastConversation = key } }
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

    private var navigation: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 9) {
                Image(systemName: "square.stack.3d.up.fill").foregroundStyle(.white)
                    .frame(width: 29,height: 29).background(.indigo.gradient, in: RoundedRectangle(cornerRadius: 8))
                Text("HarnessDesk").font(.system(size: 17, weight: .semibold))
                Spacer()
                Button { creating = true } label: { Image(systemName: "square.and.pencil").font(.system(size: 16)) }
                    .help("新建会话 (⇧⌘N)").accessibilityLabel("新建会话")
            }.buttonStyle(.plain).padding(.horizontal, 15).padding(.vertical, 15)
                .background(LinearGradient(colors: [.indigo.opacity(0.10), .clear], startPoint: .topLeading, endPoint: .bottomTrailing))
            HStack {
                Image(systemName: "magnifyingglass")
                TextField("搜索会话", text: $store.search).textFieldStyle(.plain).focused($searching)
                if store.search.isEmpty { Text("⌘F").font(.caption2.monospaced()) }
                else { Button { store.search = "" } label: { Image(systemName: "xmark.circle.fill") } }
            }.foregroundStyle(.secondary).buttonStyle(.plain).padding(8)
                .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8)).padding(.horizontal, 12)
            HStack(spacing: 18) {
                sectionButton("最近", active: !grouped) { grouped = false }
                sectionButton("分组浏览", active: grouped) { grouped = true }
                Spacer()
            }.padding(.horizontal, 16).padding(.top, 14)
            Divider()
            if grouped { BrowseTabs(order: $order).padding(.horizontal, 10).padding(.top, 10) }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if grouped {
                        let groups = LibraryGroup.make(store.sessions, order: order, search: store.search, host: { $0.machine })
                        LibraryGroups(groups: groups, order: order, searching: !store.search.isEmpty, machine: { $0.machine },
                                      selected: { $0.key == store.selected?.key }, open: { store.selected = $0 })
                        if groups.isEmpty && !store.loading { Text("没有匹配的会话").foregroundStyle(.secondary).padding() }
                    } else {
                        RecentSessions(sessions: store.sessions, search: store.search, machine: { $0.machine },
                                       selected: { $0.key == store.selected?.key }, open: { store.selected = $0 })
                    }
                    if !store.warnings.isEmpty { Text(store.warnings.joined(separator: "\n")).font(.caption).foregroundStyle(.orange).textSelection(.enabled).padding(8) }
                }.padding(.horizontal, 7).padding(.bottom, 12)
            }
            Divider()
            HStack(spacing: 10) {
                Circle().fill(store.online.isEmpty ? .gray : .green).frame(width: 7,height: 7)
                Text("\(store.online.count) 台在线").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button { Task { await store.refresh() } } label: { Image(systemName: "arrow.clockwise") }
                    .disabled(store.loading).help("刷新会话").accessibilityLabel("刷新会话")
                Button { adding = true } label: { Image(systemName: "plus.rectangle.on.folder") }.help("连接 SSH 主机").accessibilityLabel("连接 SSH 主机")
                Button { pairing = true } label: { Image(systemName: "iphone") }.help("手机连接").accessibilityLabel("手机连接")
            }.buttonStyle(.plain).padding(.horizontal, 16).padding(.vertical, 12)
        }.background(DeskInk.shelf(scheme))
    }

    private func sectionButton(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.callout.weight(active ? .semibold : .regular)).foregroundStyle(active ? Color.primary : .secondary)
                .padding(.bottom, 9).overlay(alignment: .bottom) {
                    if active { Capsule().fill(DeskInk.jade).frame(height: 2) }
                }
        }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
    }
}
