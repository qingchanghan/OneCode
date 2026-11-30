import SwiftUI

@main
struct HarnessDeskPhoneApp: App {
    var body: some Scene { WindowGroup { Workspace() } }
}

@MainActor
final class WorkspaceModel: ObservableObject {
    @Published private(set) var relay: PhoneRelay?
    @Published private(set) var catalog: PhoneCatalog?
    @Published var issue: String?
    @Published var drafts: [String: String] = [:]
    private var latestRead = UUID()

    init() { restoreIfNeeded() }

    func restoreIfNeeded() {
        guard relay == nil else { return }
        do {
            if let link = try PairingKeychain.read() { relay = PhoneRelay(pairing: try Pairing(link: link)) }
        } catch { issue = error.localizedDescription }
    }

    func pair(_ link: String) async throws {
        let candidate = PhoneRelay(pairing: try Pairing(link: link))
        let list = try await candidate.call(Command(op: "list"), as: PhoneCatalog.self)
        try Task.checkCancellation()
        try PairingKeychain.save(ConnectionToken(link)?.portable ?? link)
        latestRead = UUID()
        drafts.removeAll()
        relay = candidate
        catalog = list
        issue = nil
    }

    func refresh() async {
        guard let relay else { return }
        let revision = UUID()
        latestRead = revision
        do {
            let list = try await relay.call(Command(op: "list"), as: PhoneCatalog.self)
            guard !Task.isCancelled, revision == latestRead else { return }
            catalog = list
            issue = nil
        } catch {
            if !Task.isCancelled, revision == latestRead { issue = error.localizedDescription }
        }
    }
}

struct Workspace: View {
    @Environment(\.scenePhase) private var phase
    @StateObject private var model = WorkspaceModel()
    @State private var search = ""
    @AppStorage("library.mode") private var order = BrowseOrder(.machine)
    @Environment(\.colorScheme) private var scheme
    @State private var repairing = false
    @State private var path = [PhoneSession]()

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.relay == nil {
                    PairingView(model: model)
                } else {
                    library
                }
            }
            .navigationDestination(for: PhoneSession.self) { session in
                if let relay = model.relay {
                    ThreadView(session: session, relay: relay, host: model.catalog?.host ?? "",
                               draft: Binding(get: { model.drafts[session.identity] ?? "" },
                                              set: { model.drafts[session.identity] = $0 }))
                }
            }
        }
        .tint(DeskInk.jade)
        .onChange(of: phase) { _, next in if next == .active { model.restoreIfNeeded() } }
        .sheet(isPresented: $repairing) {
            NavigationStack {
                PairingView(model: model, completed: { path = []; repairing = false })
                    .toolbar { Button("关闭") { repairing = false } }
            }
        }
        .task(id: phase == .active && path.isEmpty && model.relay != nil && !repairing) {
            guard phase == .active, path.isEmpty, model.relay != nil, !repairing else { return }
            while !Task.isCancelled {
                await model.refresh()
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
            }
        }
    }

    private var library: some View {
        let host = model.catalog?.host ?? ""
        let groups = LibraryGroup<PhoneSession>.make(model.catalog?.sessions ?? [], order: order, search: search, host: { _ in host })
        return VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("会话").font(.largeTitle.weight(.semibold))
                    Spacer()
                    Button { repairing = true } label: { Image(systemName: "key").frame(width: 40, height: 40) }
                        .accessibilityLabel("连接设置")
                }
                if let catalog = model.catalog {
                    HStack(spacing: 6) {
                        Circle().fill(model.issue == nil ? DeskInk.jade : .orange).frame(width: 7, height: 7)
                        Text(verbatim: catalog.host)
                        Spacer()
                        Text("\(catalog.sessions.count) 条会话").monospacedDigit()
                    }.font(.caption).foregroundStyle(.secondary)
                }
                BrowseTabs(order: $order)
                HStack {
                    Image(systemName: "magnifyingglass")
                    TextField("搜索会话、项目或 Agent", text: $search).textInputAutocapitalization(.never)
                    if !search.isEmpty { Button { search = "" } label: { Image(systemName: "xmark.circle.fill") }.accessibilityLabel("清除搜索") }
                }.font(.subheadline).foregroundStyle(.secondary).padding(10)
                    .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 10))
            }.padding(.horizontal, 18).padding(.bottom, 12).background(DeskInk.shelf(scheme))
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let issue = model.issue { Label(issue, systemImage: "exclamationmark.circle").font(.callout).foregroundStyle(.secondary).padding(10) }
                    LibraryGroups(groups: groups, order: order, searching: !search.isEmpty, machine: { _ in host },
                                  selected: { _ in false }, open: { path.append($0) })
                    if model.catalog != nil && groups.isEmpty {
                        ContentUnavailableView("没有匹配的会话", systemImage: "bubble.left.and.text.bubble.right")
                    } else if model.catalog == nil && model.issue == nil { ProgressView("正在读取开发机会话").padding() }
                }.padding(.horizontal, 12).padding(.bottom)
            }.scrollDismissesKeyboard(.interactively).refreshable { await model.refresh() }
        }.background(DeskInk.paper(scheme)).toolbar(.hidden, for: .navigationBar)
    }
}
