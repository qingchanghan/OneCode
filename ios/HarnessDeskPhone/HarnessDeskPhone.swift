import SwiftUI

@main
struct HarnessDeskPhoneApp: App {
    var body: some Scene { WindowGroup { WebShellRootView().tint(Theme.ink) } }
}

@MainActor
final class WorkspaceModel: ObservableObject {
    @Published private(set) var relay: PhoneRelay?
    @Published private(set) var catalog: PhoneCatalog?
    @Published private(set) var machines: [MachineRoute] = []
    @Published private(set) var allMachines = UserDefaults.standard.object(forKey: "relay.allHosts") as? Bool ?? true
    @Published var issue: String?
    /// Unsent text per conversation, kept across launches.
    @Published var drafts: [String: String] = UserDefaults.standard.dictionary(forKey: "phone.drafts") as? [String: String] ?? [:] {
        didSet { UserDefaults.standard.set(drafts.filter { !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }, forKey: "phone.drafts") }
    }
    @Published private(set) var refreshing = false
    private var latestRead = UUID()

    func selectMachine(_ id: String) {
        guard id == "*" || machines.contains(where: { $0.id == id }) else { return }
        allMachines = id == "*"; UserDefaults.standard.set(allMachines, forKey: "relay.allHosts")
        latestRead = UUID(); catalog = nil; issue = nil
        if !allMachines { relay?.target = id; UserDefaults.standard.set(id, forKey: "relay.machine") }
        Task { await refresh() }
    }

    /// The last list, shown immediately on launch while the relay is asked again.
    private static var snapshot: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent("catalog.json")
    }

    init() {
        restoreIfNeeded()
        if relay != nil, let url = Self.snapshot, let data = try? Data(contentsOf: url),
           let saved = try? JSONDecoder().decode(PhoneCatalog.self, from: data) { catalog = saved }
    }

    func restoreIfNeeded() {
        guard relay == nil else { return }
        // Development aid: a pairing passed on launch is used without touching the keychain.
        if let link = ProcessInfo.processInfo.environment["ONECODE_PAIRING"], let pairing = try? Pairing(link: link) {
            relay = PhoneRelay(pairing: pairing, target: UserDefaults.standard.string(forKey: "relay.machine") ?? "default")
            return
        }
        do {
            if let link = try PairingKeychain.read() {
                relay = PhoneRelay(pairing: try Pairing(link: link), target: UserDefaults.standard.string(forKey: "relay.machine") ?? "default")
            }
        } catch { issue = error.localizedDescription }
    }

    func pair(_ link: String) async throws {
        var candidate = PhoneRelay(pairing: try Pairing(link: link))
        let hosts = try await candidate.machines()
        if let online = hosts.first(where: { $0.online }) { candidate.target = online.id }
        let list = try await candidate.call(Command(op: "list"), as: PhoneCatalog.self)
        try Task.checkCancellation()
        try PairingKeychain.save(ConnectionToken(link)?.portable ?? link)
        latestRead = UUID()
        drafts.removeAll()
        machines = hosts; UserDefaults.standard.set(candidate.target, forKey: "relay.machine")
        relay = candidate
        catalog = PhoneCatalog(host: list.host, sessions: list.routed(candidate.target))
        issue = nil
    }

    var onlineCount: Int { machines.filter(\.online).count }

    /// Forgets this device's pairing and everything cached from it.
    func unpair() {
        PairingKeychain.remove()
        if let url = Self.snapshot { try? FileManager.default.removeItem(at: url) }
        drafts.removeAll()
        relay = nil; catalog = nil; machines = []; issue = nil
    }
    var machineName: String { allMachines ? "全部机器" : machines.first { $0.id == relay?.target }?.name ?? "开发机" }

    func refresh() async {
        guard let relay else { return }
        let revision = UUID()
        latestRead = revision
        refreshing = true
        defer { if revision == latestRead { refreshing = false } }
        do {
            let hosts = try await relay.machines()
            guard !Task.isCancelled, revision == latestRead else { return }
            machines = hosts
            let targets = allMachines ? hosts.filter(\.online) : hosts.filter { $0.id == relay.target }
            guard !targets.isEmpty else { catalog = nil; issue = allMachines ? "没有在线的开发机" : "这台开发机当前离线"; return }
            var rows = [PhoneSession](), failures = [String]()
            await withTaskGroup(of: ([PhoneSession], String?).self) { group in
                for route in targets {
                    group.addTask {
                        do {
                            let list = try await relay.routed(route.id).call(Command(op: "list"), as: PhoneCatalog.self)
                            return (list.routed(route.id), nil)
                        } catch { return ([], route.name + " · " + error.localizedDescription) }
                    }
                }
                for await (sessions, error) in group { rows += sessions; if let error { failures.append(error) } }
            }
            guard !Task.isCancelled, revision == latestRead else { return }
            catalog = PhoneCatalog(host: allMachines ? "全部机器" : targets[0].name, sessions: rows.sorted { $0.updated > $1.updated })
            if failures.isEmpty, let url = Self.snapshot, let data = try? JSONEncoder().encode(catalog) { try? data.write(to: url, options: .atomic) }
            issue = failures.isEmpty ? nil : failures.joined(separator: "\n")
        } catch {
            if !Task.isCancelled, revision == latestRead { issue = error.localizedDescription }
        }
    }
}

enum PhoneBrowse: String, CaseIterable {
    case recent = "最近", projects = "项目", tree = "分组"
}

struct Workspace: View {
    @Environment(\.scenePhase) private var phase
    @StateObject private var model = WorkspaceModel()
    @State private var search = ""
    @AppStorage("phone.browse") private var browse = PhoneBrowse.recent
    @AppStorage("phone.agentFilter") private var agentFilter = ""
    /// Hidden from OneCode's list only; search still finds them.
    @AppStorage("phone.hidden") private var hiddenRaw = ""
    @AppStorage("library.mode") private var order = BrowseOrder(rawValue: "机器|Agent")!
    @Environment(\.colorScheme) private var scheme
    @State private var repairing = false
    @State private var creating = false
    @State private var path = [PhoneSession]()
    @FocusState private var searchFocused: Bool

    private var sessions: [PhoneSession] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let hour = Date().timeIntervalSince1970 * 1000 - 3_600_000
        return (model.catalog?.sessions ?? []).filter {
            // Sessions created but never used only clutter the list after the first hour.
            (!$0.title.hasPrefix("新会话（尚无消息）") || $0.updated > hour || !query.isEmpty)
            && (!query.isEmpty || !hiddenRaw.contains($0.identity))
            && (agentFilter.isEmpty || $0.agent == agentFilter) && $0.matches(query, host: $0.machine ?? "")
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.relay == nil { PairingView(model: model) } else { library }
            }
            .navigationDestination(for: PhoneSession.self) { session in
                if let relay = model.relay {
                    ThreadView(session: session, relay: relay.routed(session.target), host: session.machine ?? model.catalog?.host ?? "",
                               draft: Binding(get: { model.drafts[session.identity] ?? "" },
                                              set: { model.drafts[session.identity] = $0 }))
                }
            }
        }
        .tint(DeskInk.jade)
        .onChange(of: phase) { _, next in if next == .active { model.restoreIfNeeded() } }
        .sheet(isPresented: $creating) {
            if let relay = model.relay {
                PhoneCreate(relay: relay, machines: model.machines, sessions: model.catalog?.sessions ?? []) { item, notice in
                    creating = false; path.append(item)
                    Task { await model.refresh(); if let notice { model.issue = notice } }
                }
            }
        }
        .sheet(isPresented: $repairing) {
            NavigationStack {
                PhoneSettings(model: model, completed: { path = []; repairing = false })
                    .toolbar { Button("完成") { repairing = false }.fontWeight(.semibold) }
            }
        }
        .onAppear {
            // The cached list is already present on launch, so onChange would not fire for it.
            openRequestedSession()
            if requestedScreen == "create" && !creating && path.isEmpty && model.catalog != nil { creating = true }
            if requestedScreen == "prefs" { repairing = true }
        }
        .onChange(of: model.catalog?.sessions.count) { _, _ in
            openRequestedSession()
            if requestedScreen == "create" && !creating && path.isEmpty { creating = true }
        }
        .task(id: phase == .active && path.isEmpty && model.relay != nil && !repairing) {
            guard phase == .active, path.isEmpty, model.relay != nil, !repairing else { return }
            while !Task.isCancelled {
                await model.refresh()
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
            }
        }
    }

    /// Development aid: open a conversation named on launch, for screenshots.
    private func openRequestedSession() {
        guard path.isEmpty, let wanted = ProcessInfo.processInfo.environment["ONECODE_OPEN"], !wanted.isEmpty,
              let session = (model.catalog?.sessions ?? []).first(where: { $0.title.contains(wanted) || $0.id.contains(wanted) })
        else { return }
        path.append(session)
    }

    private var requestedScreen: String { ProcessInfo.processInfo.environment["ONECODE_SCREEN"] ?? "" }

    // MARK: library

    private var library: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                searchField
                filters
                if let issue = model.issue {
                    Label(issue, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.orange)
                        .padding(.horizontal, 14).padding(.vertical, 9).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                        .padding(.horizontal, 14).padding(.bottom, 8)
                }
                content
                if !hiddenRaw.isEmpty {
                    let count = hiddenRaw.split(separator: "\n").count
                    Button("显示已隐藏的 \(count) 条会话") { hiddenRaw = "" }
                        .font(.footnote).frame(maxWidth: .infinity).padding(.top, 14)
                }
            }.padding(.bottom, 90)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await model.refresh() }
        .background(DeskInk.shelf(scheme))
        .navigationTitle("会话")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Menu {
                    Button { model.selectMachine("*") } label: {
                        Label("全部机器", systemImage: model.allMachines ? "checkmark" : "rectangle.stack")
                    }
                    ForEach(model.machines) { machine in
                        Button { model.selectMachine(machine.id) } label: {
                            Label(machine.name + (machine.online ? "" : " · 离线"),
                                  systemImage: !model.allMachines && model.relay?.target == machine.id ? "checkmark" : (machine.online ? "desktopcomputer" : "bolt.horizontal"))
                        }
                    }
                    Divider()
                    Button("连接设置", systemImage: "key") { repairing = true }
                } label: {
                    HStack(spacing: 5) {
                        Circle().fill(model.machines.isEmpty ? Color.secondary.opacity(0.4) : model.onlineCount > 0 ? Color.green : Color.orange)
                            .frame(width: 6, height: 6)
                        Text(model.machineName).font(.subheadline.weight(.semibold))
                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(.secondary)
                    }
                }.accessibilityLabel("选择机器，当前 " + model.machineName)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { repairing = true } label: { Image(systemName: "gearshape") }
                    .accessibilityLabel("连接设置")
            }
        }
        .safeAreaInset(edge: .bottom) {
            Button { creating = true } label: {
                Label("新会话", systemImage: "square.and.pencil").font(.body.weight(.semibold))
                    .padding(.horizontal, 20).frame(height: 50)
                    .background(DeskInk.jade, in: Capsule()).foregroundStyle(.white)
                    .shadow(color: DeskInk.jade.opacity(0.35), radius: 10, y: 4)
            }.padding(.bottom, 6).disabled(!model.machines.contains(where: \.online))
                .opacity(model.machines.contains(where: \.online) ? 1 : 0.5)
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("搜索会话、项目或 Agent", text: $search)
                .textInputAutocapitalization(.never).autocorrectionDisabled().focused($searchFocused)
            if !search.isEmpty {
                Button { search = "" } label: { Image(systemName: "xmark.circle.fill") }.accessibilityLabel("清除搜索")
                    .foregroundStyle(.tertiary).accessibilityLabel("清除搜索")
            }
        }.font(.subheadline).padding(.horizontal, 12).frame(height: 38)
            .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 11))
            .padding(.horizontal, 14).padding(.top, 8).padding(.bottom, 10)
    }

    private var filters: some View {
        VStack(spacing: 8) {
            Picker("浏览方式", selection: $browse) {
                ForEach(PhoneBrowse.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }.pickerStyle(.segmented).padding(.horizontal, 14)
            if browse == .tree {
                BrowseTabs(order: $order).padding(.horizontal, 14)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    PhoneChip(title: "全部", selected: agentFilter.isEmpty) { agentFilter = "" }
                    ForEach(availableAgents, id: \.self) { name in
                        PhoneChip(title: name, agent: name, selected: agentFilter == name) {
                            agentFilter = agentFilter == name ? "" : name
                        }
                    }
                }.padding(.horizontal, 14)
            }
        }.padding(.bottom, 10)
    }

    private var availableAgents: [String] {
        let present = Set((model.catalog?.sessions ?? []).map(\.agent))
        return ["Codex", "DeepSeek Harness", "Claude Code", "Antigravity"].filter { present.contains($0) }
    }

    @ViewBuilder private var content: some View {
        if model.catalog == nil && model.issue == nil {
            ProgressView("正在读取开发机会话").frame(maxWidth: .infinity).padding(.top, 60)
        } else if sessions.isEmpty {
            ContentUnavailableView(search.isEmpty ? "暂无会话" : "没有匹配的会话",
                                   systemImage: search.isEmpty ? "bubble.left.and.text.bubble.right" : "magnifyingglass",
                                   description: Text(search.isEmpty ? "点下方「新会话」开始，或切换机器。" : "换个关键词试试。"))
                .padding(.top, 40)
        } else {
            switch browse {
            case .recent: dateSections
            case .projects: groupSections(by: { [$0.machine ?? "", $0.project] }, title: { $0.folderName },
                                          detail: { [$0.machine ?? "", $0.project].filter { !$0.isEmpty }.joined(separator: " · ") },
                                          symbol: { _ in "folder" })
            case .tree:
                // Stacked machine / Agent / project levels, in the order chosen above.
                LibraryGroups(groups: LibraryGroup.make(sessions, order: order, search: "", host: { $0.machine ?? "" }),
                              order: order, searching: !search.isEmpty, machine: { $0.machine ?? "" },
                              selected: { _ in false }, open: { path.append($0) })
                    .padding(.horizontal, 12)
            }
        }
    }

    private var dateSections: some View {
        let buckets = Dictionary(grouping: sessions) { PhoneDate.bucket($0.updated) }
        return ForEach(PhoneDate.order, id: \.self) { name in
            if let rows = buckets[name] {
                Section {
                    card(rows)
                } header: { sectionHeader(name, count: rows.count) }
            }
        }
    }

    private func groupSections(by key: @escaping (PhoneSession) -> [String], title: @escaping (PhoneSession) -> String,
                               detail: @escaping (PhoneSession) -> String, symbol: @escaping (PhoneSession) -> String) -> some View {
        let groups = Dictionary(grouping: sessions) { key($0).joined(separator: "\u{1f}") }
            .map { (id: $0.key, rows: $0.value) }
            .sorted { ($0.rows.first?.updated ?? 0) > ($1.rows.first?.updated ?? 0) }
        return ForEach(groups, id: \.id) { group in
            if let first = group.rows.first {
                Section {
                    card(group.rows)
                } header: {
                    HStack(spacing: 7) {
                        if symbol(first).isEmpty { AgentMark(agent: first.agent, size: 15) }
                        else { Image(systemName: symbol(first)).font(.system(size: 12)).foregroundStyle(.secondary) }
                        Text(title(first)).font(.footnote.weight(.semibold))
                        if !detail(first).isEmpty {
                            Text(detail(first)).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                        }
                        Spacer()
                        Text("\(group.rows.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }.padding(.horizontal, 20).padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading).background(.bar)
                }
            }
        }
    }

    private func sectionHeader(_ title: String, count: Int) -> some View {
        HStack {
            Text(title).font(.footnote.weight(.semibold))
            Spacer()
            Text("\(count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
        }.foregroundStyle(.secondary).padding(.horizontal, 20).padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading).background(.bar)
    }

    private func card(_ rows: [PhoneSession]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.identity) { index, session in
                Button { path.append(session) } label: {
                    PhoneSessionRow(session: session, showsMachine: model.allMachines,
                                    drafted: !(model.drafts[session.identity] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }.buttonStyle(PhoneRowStyle())
                    .contextMenu {
                        Button("从列表隐藏", systemImage: "eye.slash") {
                            hiddenRaw = (Set(hiddenRaw.split(separator: "\n").map(String.init)).union([session.identity])).sorted().joined(separator: "\n")
                        }
                        Button("复制标题", systemImage: "doc.on.doc") { Clipboard.copy(session.shortTitle) }
                        Button("复制会话 ID", systemImage: "number") { Clipboard.copy(session.id) }
                        if !session.project.isEmpty { Button("复制项目路径", systemImage: "folder") { Clipboard.copy(session.project) } }
                    } preview: {
                        PhoneSessionRow(session: session).frame(width: 340).background(DeskInk.raised(scheme))
                    }
                if index < rows.count - 1 {
                    Divider().padding(.leading, 52)
                }
            }
        }.background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
            .padding(.horizontal, 14).padding(.bottom, 14)
    }
}

enum PhoneDate {
    static let order = ["今天", "昨天", "本周", "更早"]
    static func bucket(_ ms: Double) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000), cal = Calendar.current
        if cal.isDateInToday(date) { return "今天" }
        if cal.isDateInYesterday(date) { return "昨天" }
        return -date.timeIntervalSinceNow < 7 * 86400 ? "本周" : "更早"
    }
    private static let clock: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()
    private static let weekday: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "zh_CN"); f.dateFormat = "EEE"; return f }()
    /// Rows sit under 今天 / 昨天 / 本周 headings, so the day is not repeated.
    static func stamp(_ ms: Double) -> String {
        guard ms > 0 else { return "" }
        let date = Date(timeIntervalSince1970: ms / 1000), cal = Calendar.current
        let seconds = -date.timeIntervalSinceNow
        if seconds < 60 { return "刚刚" }
        if seconds < 3600 { return "\(Int(seconds / 60)) 分钟前" }
        if cal.isDateInToday(date) || cal.isDateInYesterday(date) { return clock.string(from: date) }
        if seconds < 7 * 86400 { return weekday.string(from: date) }
        if cal.isDate(date, equalTo: Date(), toGranularity: .year) { return date.formatted(.dateTime.month(.defaultDigits).day()) }
        return date.formatted(.dateTime.year(.twoDigits).month(.defaultDigits).day())
    }
}

struct PhoneSessionRow: View {
    let session: PhoneSession
    @Environment(\.colorScheme) private var scheme
    var showsMachine = true
    var drafted = false
    var body: some View {
        HStack(spacing: 11) {
            AgentMark(agent: session.agent, size: 22)
                .frame(width: 32, height: 32)
                .background(scheme == .dark ? Color.white.opacity(0.07) : Color.white, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.6))
                .overlay(alignment: .bottomTrailing) {
                    if session.running == true {
                        ProgressView().controlSize(.mini).scaleEffect(0.7).frame(width: 14, height: 14)
                            .background(Circle().fill(DeskInk.raised(scheme))).offset(x: 4, y: 4)
                    }
                }
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: session.shortTitle).font(.callout.weight(.medium)).lineLimit(2)
                    .foregroundStyle(.primary).multilineTextAlignment(.leading)
                HStack(spacing: 5) {
                    if session.subagent == true { Image(systemName: "arrow.triangle.branch") }
                    if session.archived == true { Image(systemName: "archivebox") }
                    Text(session.folderName).lineLimit(1)
                    if showsMachine, let machine = session.machine, !machine.isEmpty {
                        Text("·")
                        Text(machine).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if drafted { Text("草稿").foregroundStyle(DeskInk.jade).fontWeight(.medium) }
                    if session.running == true { Text("回复中").foregroundStyle(Theme.running(scheme)).fontWeight(.medium) }
                    else { Text(PhoneDate.stamp(session.updated)).monospacedDigit() }
                }.font(.caption).foregroundStyle(.secondary)
            }
            Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(.tertiary)
        }.padding(.horizontal, 13).padding(.vertical, 11).contentShape(Rectangle())
    }
}

struct PhoneChip: View {
    let title: String
    var agent: String? = nil
    let selected: Bool
    let action: () -> Void
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let agent { AgentMark(agent: agent, size: 13) }
                Text(title).font(.footnote.weight(selected ? .semibold : .regular)).lineLimit(1)
            }.padding(.horizontal, 11).frame(height: 30)
                .background(selected ? DeskInk.jade.opacity(0.14) : DeskInk.raised(scheme), in: Capsule())
                .overlay { Capsule().strokeBorder(selected ? DeskInk.jade.opacity(0.5) : Color.primary.opacity(0.07)) }
                .foregroundStyle(selected ? DeskInk.jade : Color.primary)
        }.buttonStyle(.plain)
    }
}

struct PhoneRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.background(Color.primary.opacity(configuration.isPressed ? 0.06 : 0))
    }
}

/// Gear sheet: which machines are reachable, list preferences, re-pair or forget this device.
struct PhoneSettings: View {
    @ObservedObject var model: WorkspaceModel
    let completed: () -> Void
    @AppStorage("phone.hidden") private var hiddenRaw = ""
    @State private var confirmUnpair = false
    var body: some View {
        Form {
            Section {
                if model.machines.isEmpty {
                    Label("正在读取机器…", systemImage: "hourglass").foregroundStyle(.secondary)
                }
                ForEach(model.machines) { machine in
                    let count = model.catalog?.sessions.filter { $0.target == machine.id }.count ?? 0
                    HStack {
                        Circle().fill(machine.online ? Color.green : Color.orange).frame(width: 8, height: 8)
                        Text(machine.name)
                        Spacer()
                        Text(machine.online ? "\(count) 个会话" : "离线").foregroundStyle(.secondary).font(.subheadline)
                    }
                }
            } header: { Text("机器") } footer: {
                if let host = model.relay?.pairing.endpoint.host { Text("通过中转 \(host) 连接。每台开发机各自建立加密连接。") }
            }
            Section("会话列表") {
                Button("显示已隐藏的会话（\(hiddenRaw.split(separator: "\n").count) 条）") { hiddenRaw = "" }
                    .disabled(hiddenRaw.isEmpty)
            }
            Section {
                NavigationLink("重新配对") { PairingView(model: model, completed: completed) }
                Button("断开此设备", role: .destructive) { confirmUnpair = true }
            } footer: { Text("断开会删除这台设备上的连接令牌、会话列表缓存和草稿；开发机上的会话不受影响。") }
            Section {
                LabeledContent("版本", value: (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "") +
                               " (" + (Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "") + ")")
            }
        }
        .navigationTitle("设置").navigationBarTitleDisplayMode(.inline)
        .task { if model.machines.isEmpty { await model.refresh() } }
        .confirmationDialog("断开此设备？", isPresented: $confirmUnpair, titleVisibility: .visible) {
            Button("断开", role: .destructive) { model.unpair(); completed() }
        } message: { Text("之后需要重新扫描配对二维码。") }
    }
}
