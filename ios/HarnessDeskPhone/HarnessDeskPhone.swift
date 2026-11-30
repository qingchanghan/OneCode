import SwiftUI

@main
struct HarnessDeskPhoneApp: App {
    var body: some Scene { WindowGroup { Workspace() } }
}

@MainActor
final class WorkspaceModel: ObservableObject {
    @Published private(set) var relay: PhoneRelay?
    @Published private(set) var catalog: PhoneCatalog?
    @Published private(set) var machines: [MachineRoute] = []
    @Published private(set) var allMachines = UserDefaults.standard.object(forKey:"relay.allHosts") as? Bool ?? true
    func selectMachine(_ id:String) {
        guard id=="*" || machines.contains(where:{$0.id==id}) else {return}
        allMachines=id=="*"; UserDefaults.standard.set(allMachines,forKey:"relay.allHosts")
        latestRead=UUID(); catalog=nil; issue=nil
        if !allMachines { relay?.target=id; UserDefaults.standard.set(id,forKey:"relay.machine") }
        Task { await refresh() }
    }
    @Published var issue: String?
    @Published var drafts: [String: String] = [:]
    private var latestRead = UUID()

    init() { restoreIfNeeded() }

    func restoreIfNeeded() {
        guard relay == nil else { return }
        do {
            if let link = try PairingKeychain.read() { relay = PhoneRelay(pairing: try Pairing(link: link),target:UserDefaults.standard.string(forKey:"relay.machine") ?? "default") }
        } catch { issue = error.localizedDescription }
    }

    func pair(_ link: String) async throws {
        var candidate = PhoneRelay(pairing: try Pairing(link: link))
        let hosts=try await candidate.machines()
        if let online=hosts.first(where:{$0.online}) { candidate.target=online.id }
        let list = try await candidate.call(Command(op: "list"), as: PhoneCatalog.self)
        try Task.checkCancellation()
        try PairingKeychain.save(ConnectionToken(link)?.portable ?? link)
        latestRead = UUID()
        drafts.removeAll()
        machines=hosts; UserDefaults.standard.set(candidate.target,forKey:"relay.machine")
        relay = candidate
        catalog = PhoneCatalog(host:list.host,sessions:list.routed(candidate.target))
        issue = nil
    }

    func refresh() async {
        guard let relay else { return }
        let revision = UUID()
        latestRead = revision
        do {
            let hosts=try await relay.machines()
            guard !Task.isCancelled, revision==latestRead else { return }
            machines=hosts
            let targets=allMachines ? hosts.filter(\.online) : hosts.filter{$0.id==relay.target}
            guard !targets.isEmpty else {catalog=nil;issue="开发机离线";return}
            var rows=[PhoneSession](), failures=[String]()
            await withTaskGroup(of: ([PhoneSession],String?).self) { group in
                for route in targets {
                    group.addTask {
                        do {
                            let list=try await relay.routed(route.id).call(Command(op:"list"),as:PhoneCatalog.self)
                            return (list.routed(route.id),nil)
                        } catch { return ([],route.name+" · "+error.localizedDescription) }
                    }
                }
                for await (sessions,error) in group { rows+=sessions; if let error {failures.append(error)} }
            }
            guard !Task.isCancelled, revision==latestRead else { return }
            catalog=PhoneCatalog(host:allMachines ? "全部机器" : targets[0].name,sessions:rows.sorted{$0.updated>$1.updated})
            issue=failures.isEmpty ? nil : failures.joined(separator:"\n")
        } catch {
            if !Task.isCancelled, revision == latestRead { issue = error.localizedDescription }
        }
    }
}

private struct PhoneCreate: View {
    let relay: PhoneRelay
    let machines: [MachineRoute]
    let sessions: [PhoneSession]
    @State private var target=""
    private var destination:String { target.isEmpty ? (machines.first(where:{$0.id==relay.target && $0.online})?.id ?? machines.first(where:{$0.online})?.id ?? relay.target):target }
    private var projects:[String] { sessions.filter{$0.target==destination}.map(\.project) }
    let complete: (PhoneSession,String?)->Void
    @Environment(\.dismiss) private var dismiss
    @State private var agent="Codex"
    @State private var project=""
    @State private var message=""
    @State private var error=""
    @State private var busy=false
    private var needsPrompt: Bool { agent=="Claude Code" || agent=="Antigravity" }
    private struct Created: Decodable { let id,project:String; let notice:String? }
    var body: some View {
        NavigationStack { Form {
            Picker("机器",selection:Binding(get:{destination},set:{target=$0;project=""})) { ForEach(machines.filter(\.online)){ machine in Text(machine.name).tag(machine.id) } }
            Picker("Agent",selection:$agent) { ForEach(["Codex","DeepSeek Harness","Claude Code","Antigravity"],id:\.self){Text($0)} }
            TextField("目标机上的项目路径",text:$project).textInputAutocapitalization(.never).autocorrectionDisabled()
            Menu("最近使用的项目") { ForEach(Array(Set(projects.filter{!$0.isEmpty})).sorted(),id:\.self){p in Button(p){project=p}} }
            if needsPrompt { TextField("首条消息",text:$message,axis:.vertical) }
            if !error.isEmpty { Text(error).foregroundStyle(.secondary) }
            Button("创建会话") { Task { await create() } }.disabled(project.isEmpty || (needsPrompt && message.isEmpty))
            if busy { ProgressView() }
        }.disabled(busy).interactiveDismissDisabled(busy).navigationTitle("新建会话")
        .toolbar { Button("关闭"){dismiss()}.disabled(busy) } }
    }
    private func create() async {
        guard !busy else {return}; busy=true;defer{busy=false}
        do {
            var cmd=Command(op:"create",agent:agent,text:message);cmd.project=project
            let created=try await relay.routed(destination).call(cmd,as:Created.self)
            complete(PhoneSession(id:created.id,agent:agent,title:message.isEmpty ? "新会话":message,project:created.project,updated:Date().timeIntervalSince1970*1000,archived:false,subagent:false,target:destination,machine:machines.first(where:{$0.id==destination})?.name),created.notice)
        } catch { self.error=error.localizedDescription }
    }
}

struct Workspace: View {
    @Environment(\.scenePhase) private var phase
    @StateObject private var model = WorkspaceModel()
    @State private var search = ""
    @AppStorage("library.mode") private var order = BrowseOrder(rawValue: "机器|Agent")!
    @Environment(\.colorScheme) private var scheme
    @State private var repairing = false
    @State private var creating = false
    @State private var grouped = false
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
                    ThreadView(session: session, relay: relay.routed(session.target), host: session.machine ?? model.catalog?.host ?? "",
                               draft: Binding(get: { model.drafts[session.identity] ?? "" },
                                              set: { model.drafts[session.identity] = $0 }))
                }
            }
        }
        .tint(DeskInk.jade)
        .onChange(of: phase) { _, next in if next == .active { model.restoreIfNeeded() } }
        .sheet(isPresented:$creating) {
            if let relay=model.relay { PhoneCreate(relay:relay,machines:model.machines,sessions:model.catalog?.sessions ?? []) { item, notice in
                creating=false; path.append(item)
                Task { await model.refresh(); if let notice { model.issue=notice } }
            } }
        }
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
        let host: (PhoneSession)->String = { $0.machine ?? "" }
        return sessionList(grouped: grouped, host: host)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 0) {
                    Divider()
                    HStack(spacing: 12) {
                        libraryTab("最近", icon: "clock", isGroup: false)
                        libraryTab("分组", icon: "square.stack.3d.up", isGroup: true)
                    }.padding(.horizontal, 16).padding(.vertical, 3)
                }.background(.bar)
            }
        .navigationTitle(grouped ? "分组浏览" : "最近会话")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    Button("全部机器", systemImage: model.allMachines ? "checkmark" : "desktopcomputer") {
                        model.selectMachine("*")
                    }
                    ForEach(model.machines) { machine in
                        Button(machine.name + (machine.online ? "" : " · 离线"),
                               systemImage: !model.allMachines && model.relay?.target == machine.id ? "checkmark" : "desktopcomputer") {
                            model.selectMachine(machine.id)
                        }
                    }
                    Divider()
                    Button("连接设置", systemImage: "key") { repairing = true }
                } label: {
                    Image(systemName: "server.rack").accessibilityLabel("选择机器与连接设置")
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("新建会话", systemImage: "square.and.pencil") { creating = true }
                    .disabled(!model.machines.contains(where: \.online))
            }
        }
    }

    private func libraryTab(_ title: String, icon: String, isGroup: Bool) -> some View {
        Button { grouped = isGroup } label: {
            Label(title, systemImage: icon).font(.subheadline.weight(grouped == isGroup ? .semibold : .regular))
                .frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(grouped == isGroup ? Color.primary : .secondary)
                .contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityAddTraits(grouped == isGroup ? .isSelected : [])
    }

    private func sessionList(grouped: Bool, host: @escaping (PhoneSession) -> String) -> some View {
        let sessions = model.catalog?.sessions ?? []
        let groups = grouped ? LibraryGroup.make(sessions, order: order, search: search, host: host) : []
        return VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 7) {
                    Circle().fill(model.issue != nil ? Color.orange : model.catalog == nil ? .secondary : .green)
                        .frame(width: 6, height: 6)
                    Text(model.allMachines ? "\(model.machines.filter(\.online).count) 台机器在线" : model.catalog?.host ?? "正在连接")
                    Spacer()
                    if model.catalog != nil { Text("\(sessions.count) 条会话").monospacedDigit() }
                }.font(.caption).foregroundStyle(.secondary)
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索会话、项目或 Agent", text: $search)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    if !search.isEmpty {
                        Button("清除搜索", systemImage: "xmark.circle.fill") { search = "" }.labelStyle(.iconOnly)
                    }
                }.font(.subheadline).padding(11)
                 .background(Color.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 11))
                if grouped { BrowseTabs(order: $order) }
            }.padding(.horizontal, 18).padding(.vertical, 10)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let issue = model.issue {
                        Label(issue, systemImage: "exclamationmark.circle").font(.callout).foregroundStyle(.secondary).padding(10)
                    }
                    if grouped {
                        LibraryGroups(groups: groups, order: order, searching: !search.isEmpty, machine: host,
                                      selected: { _ in false }, open: { path.append($0) })
                    } else {
                        RecentSessions(sessions: sessions, search: search, machine: host,
                                       selected: { _ in false }, open: { path.append($0) })
                    }
                    if model.catalog != nil && !sessions.contains(where: { $0.matches(search.trimmingCharacters(in: .whitespacesAndNewlines), host: host($0)) }) {
                        ContentUnavailableView(search.isEmpty ? "暂无会话" : "没有匹配的会话", systemImage: "bubble.left.and.text.bubble.right")
                    } else if model.catalog == nil && model.issue == nil { ProgressView("正在读取开发机会话").padding() }
                }.padding(.horizontal, 12).padding(.bottom)
            }.scrollDismissesKeyboard(.interactively).refreshable { await model.refresh() }
        }.background(DeskInk.paper(scheme))
    }
}
