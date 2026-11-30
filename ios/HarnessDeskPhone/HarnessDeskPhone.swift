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

    init() {
        do {
            if let link = try PairingKeychain.read() { relay = PhoneRelay(pairing: try Pairing(link: link)) }
        } catch { issue = error.localizedDescription }
    }

    func pair(_ link: String) async throws {
        let candidate = PhoneRelay(pairing: try Pairing(link: link))
        let list = try await candidate.call(Command(op: "list"), as: PhoneCatalog.self)
        try Task.checkCancellation()
        try PairingKeychain.save(link)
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

private enum SectionMode: String, CaseIterable { case agent = "Agent", project = "项目" }

struct Workspace: View {
    @Environment(\.scenePhase) private var phase
    @StateObject private var model = WorkspaceModel()
    @State private var search = ""
    @State private var grouping = SectionMode.agent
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
        .tint(Color(red: 0.10, green: 0.51, blue: 0.39))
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

    private var matches: [PhoneSession] {
        (model.catalog?.sessions ?? []).filter { item in
            search.isEmpty || [item.title, item.project, item.agent].contains { $0.localizedCaseInsensitiveContains(search) }
        }
    }

    private var library: some View {
        let groups = Dictionary(grouping: matches) { session in
            grouping == .agent ? session.agent : (session.project.isEmpty ? "无项目" : session.project)
        }
        return List {
            if let issue = model.issue {
                Label(issue, systemImage: "exclamationmark.circle").foregroundStyle(.secondary)
            }
            if let catalog = model.catalog {
                Section {
                    Label(catalog.host, systemImage: "server.rack")
                        .badge(catalog.sessions.count)
                        .accessibilityLabel("\(catalog.host)，\(catalog.sessions.count) 条会话")
                }
            }
            ForEach(groups.keys.sorted(), id: \.self) { key in
                Section(key) {
                    ForEach(groups[key] ?? [], id: \.identity) { item in
                        NavigationLink(value: item) {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(item.title.isEmpty ? item.id : item.title).lineLimit(2)
                                Text(grouping == .project ? item.agent : (item.project.isEmpty ? "无项目" : item.project))
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                            }.padding(.vertical, 3)
                        }
                    }
                }
            }
            if model.catalog != nil, groups.isEmpty {
                ContentUnavailableView("没有匹配的会话", systemImage: "bubble.left.and.text.bubble.right")
            } else if model.catalog == nil, model.issue == nil {
                ProgressView("正在读取开发机会话")
            }
        }
        .navigationTitle("会话")
        .searchable(text: $search, prompt: "搜索会话、项目或 Agent")
        .refreshable { await model.refresh() }
        .toolbar {
            Menu {
                Picker("分组", selection: $grouping) {
                    ForEach(SectionMode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
                Button("重新配对", systemImage: "qrcode") { repairing = true }
            } label: { Label("会话选项", systemImage: "ellipsis.circle") }
        }
    }
}
