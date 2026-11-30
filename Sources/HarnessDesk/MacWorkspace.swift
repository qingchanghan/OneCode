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
            if sidebar { navigation.frame(minWidth: 232, idealWidth: 264, maxWidth: 300).ignoresSafeArea(.container, edges: .top) }
            VStack(spacing: 0) {
                if let session = store.selected {
                    Conversation(session: session, sidebarVisible: sidebar, toggleSidebar: { sidebar.toggle() }).id(session.key)
                } else {
                    WorkspaceHeader(sidebarVisible: sidebar, toggleSidebar: { sidebar.toggle() }) { EmptyView() }
                    Spacer()
                    if store.loading { ProgressView("正在读取会话") }
                    else { Label("选择会话", systemImage: "bubble.left.and.bubble.right").foregroundStyle(.secondary) }
                    Spacer()
                }
            }.frame(minWidth: 440, maxWidth: .infinity, maxHeight: .infinity).background(DeskInk.paper(scheme)).ignoresSafeArea(.container, edges: .top)
        }.frame(minWidth: 720, minHeight: 510)
        .ignoresSafeArea(.container, edges: .top)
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
            SidebarTitlebar { creating = true }
            HStack {
                Image(systemName: "magnifyingglass")
                TextField("搜索会话", text: $store.search).textFieldStyle(.plain).focused($searching)
                if store.search.isEmpty { Text("⌘F").font(.caption2.monospaced()) }
                else { Button { store.search = "" } label: { Image(systemName: "xmark.circle.fill") } }
            }.foregroundStyle(.secondary).buttonStyle(.plain).padding(.horizontal, 9).frame(height: 30)
                .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 6)).padding(.horizontal, 12).padding(.top, 4)
            HStack(spacing: 18) {
                sectionButton("最近", active: !grouped) { grouped = false }
                sectionButton("分组浏览", active: grouped) { grouped = true }
                Spacer()
            }.padding(.horizontal, 16).padding(.top, 14)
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
                }.padding(.horizontal, MacChrome.sidebarInset).padding(.bottom, 12)
            }
            HStack {
                Text("\(store.online.count) 台在线").font(.system(size: 11)).foregroundStyle(.secondary)
                Spacer()
                Menu {
                    Button("刷新会话") { Task { await store.refresh() } }.disabled(store.loading)
                    Button("连接 SSH 主机") { adding = true }
                    Button("手机连接") { pairing = true }
                } label: { Image(systemName: "ellipsis").frame(width: 26, height: 24) }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                    .accessibilityLabel("连接与刷新").help("连接与刷新")
            }.padding(.leading, 17).padding(.trailing, 12).frame(height: 34)
        }.background(DeskInk.shelf(scheme))
    }

    private func sectionButton(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.callout.weight(active ? .semibold : .regular)).foregroundStyle(active ? Color.primary : .secondary)
                .padding(.bottom, 9).overlay(alignment: .bottom) {
                    if active { Capsule().fill(.primary).frame(height: 2) }
                }
        }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : [])
    }
}
