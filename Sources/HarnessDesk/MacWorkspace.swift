import SwiftUI
import AppKit

struct WorkspaceView: View {
    @StateObject private var store = Desk()
    @AppStorage("library.mode") private var mode = BrowseMode.machine
    @Environment(\.colorScheme) private var scheme
    @FocusState private var searching: Bool
    @State private var adding = false
    @State private var pairing = false
    @State private var alias = ""

    var body: some View {
        HSplitView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "terminal.fill").font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(.white).frame(width: 32, height: 32)
                        .background(Color(red: 0.15, green: 0.31, blue: 0.26), in: RoundedRectangle(cornerRadius: 9))
                    Button { store.selected = nil } label: {
                        Text("HarnessDesk").font(.system(size: 20, weight: .semibold, design: .rounded))
                    }.buttonStyle(.plain).help("最近会话")
                    Spacer()
                    Button { Task { await store.refresh() } } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.plain).disabled(store.loading).help("刷新会话")
                }.padding(.horizontal, 18).padding(.vertical, 15)
                BrowseTabs(mode: $mode).padding(.horizontal, 14)
                HStack(spacing: 7) {
                    Image(systemName: "magnifyingglass")
                    TextField("搜索会话", text: $store.search).textFieldStyle(.plain).focused($searching)
                    if !store.search.isEmpty {
                        Button { store.search = "" } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.plain)
                    } else { Text("⌘F").font(.caption.monospaced()) }
                }.foregroundStyle(.secondary).padding(9)
                    .background(DeskInk.paper(scheme), in: RoundedRectangle(cornerRadius: 9))
                    .overlay(RoundedRectangle(cornerRadius: 9).stroke(DeskInk.edge))
                    .padding(.horizontal, 15).padding(.vertical, 12)
                Divider()
                let groups = LibraryGroup<Session>.make(store.sessions, mode: mode, search: store.search, host: { $0.machine })
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        LibraryGroups(groups: groups, mode: mode, searching: !store.search.isEmpty, machine: { $0.machine },
                                      selected: { $0.key == store.selected?.key }, open: { store.selected = $0 })
                        if groups.isEmpty && !store.loading { Text("没有匹配的会话").foregroundStyle(.secondary).padding() }
                        if store.loading { ProgressView().controlSize(.small).padding() }
                        if !store.warnings.isEmpty { Text(store.warnings.joined(separator: "\n")).font(.caption).foregroundStyle(.orange).padding(8).textSelection(.enabled) }
                    }.padding(.horizontal, 10).padding(.bottom, 16)
                }
                Divider()
                HStack {
                    Circle().fill(store.online.isEmpty ? Color.secondary : DeskInk.jade).frame(width: 7, height: 7)
                    Text("\(store.online.count) 台在线").font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Button { pairing = true } label: { Label("手机连接", systemImage: "iphone").font(.caption) }.help("复制手机连接令牌")
                    Button { adding = true } label: { Image(systemName: "plus") }.help("连接 SSH 主机")
                }.buttonStyle(.borderless).padding(.horizontal, 16).padding(.vertical, 12)
            }.frame(minWidth: 270, idealWidth: 315, maxWidth: 360).background(DeskInk.shelf(scheme))
            Group {
                if let session = store.selected { Conversation(session: session).id(session.key) }
                else { recent }
            }.frame(maxWidth: .infinity, maxHeight: .infinity).background(DeskInk.paper(scheme))
        }.frame(minWidth: 780, minHeight: 510).tint(DeskInk.jade)
        .background(Button("搜索会话") { searching = true }.keyboardShortcut("f").hidden())
        .task { await store.refresh() }
        .sheet(isPresented: $pairing) { MacPairingView() }
        .sheet(isPresented: $adding) {
            VStack(alignment: .leading, spacing: 16) {
                Label("连接 SSH 主机", systemImage: "server.rack").font(.title2.weight(.semibold))
                TextField("SSH 配置中的主机别名", text: $alias)
                HStack { Spacer(); Button("取消") { adding = false }; Button("连接") {
                    store.add(alias); adding = false; alias = ""; Task { await store.refresh() }
                }.disabled(alias.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).keyboardShortcut(.defaultAction) }
            }.padding(24).frame(width: 380)
        }
    }

    private var recent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Image(systemName: "clock.arrow.circlepath").font(.system(size: 28, weight: .light)).foregroundStyle(DeskInk.jade)
                Text("最近会话").font(.system(size: 34, weight: .semibold, design: .serif)).padding(.top, 12)
                Text("\(store.sessions.count) 条会话 · \(store.online.count) 台在线主机")
                    .font(.callout).foregroundStyle(.secondary).padding(.top, 5).padding(.bottom, 24)
                ForEach(store.sessions.prefix(8), id: \.key) { s in
                    Button { store.selected = s } label: {
                        LibraryRow(session: s, context: [s.machine, s.agent, s.folder].joined(separator: " · "))
                    }.buttonStyle(.plain)
                    Divider()
                }
            }.frame(maxWidth: 730, alignment: .leading).padding(.horizontal, 32).padding(.top, 42)
                .frame(maxWidth: .infinity)
        }
    }
}
