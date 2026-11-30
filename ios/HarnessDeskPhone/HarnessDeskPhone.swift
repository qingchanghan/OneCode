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
    @AppStorage("library.mode") private var order = BrowseOrder(.machine)
    @Environment(\.colorScheme) private var scheme
    @State private var repairing = false
    @State private var creating = false
    @AppStorage("phone.groups") private var grouped=false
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
        let groups = LibraryGroup<PhoneSession>.make(model.catalog?.sessions ?? [], order: order, search: search, host: host)
        return VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("会话").font(.largeTitle.weight(.semibold))
                    Spacer()
                    Button { creating=true } label: { Image(systemName:"square.and.pencil").frame(width:36,height:40) }.accessibilityLabel("新建会话")
                    Button { repairing = true } label: { Image(systemName: "key").frame(width: 40, height: 40) }
                        .accessibilityLabel("连接设置")
                }
                if let relay=model.relay, !model.machines.isEmpty {
                    Picker("开发机",selection:Binding(get:{model.allMachines ? "*" : relay.target},set:{model.selectMachine($0)})) {
                        Text("全部机器").tag("*")
                        ForEach(model.machines) { host in Text(host.name + (host.online ? "" : " · 离线")).tag(host.id) }
                    }.pickerStyle(.menu)
                }
                if let catalog = model.catalog {
                    HStack(spacing: 6) {
                        Circle().fill(model.issue == nil ? DeskInk.jade : .orange).frame(width: 7, height: 7)
                        Text(verbatim: catalog.host)
                        Spacer()
                        Text("\(catalog.sessions.count) 条会话").monospacedDigit()
                    }.font(.caption).foregroundStyle(.secondary)
                }
                Picker("会话视图",selection:$grouped) { Text("最近").tag(false);Text("分组浏览").tag(true) }.pickerStyle(.segmented)
                if grouped { BrowseTabs(order: $order) }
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
                    if grouped { LibraryGroups(groups: groups, order: order, searching: !search.isEmpty, machine: host,
                                  selected: { _ in false }, open: { path.append($0) }) } else {
                        RecentSessions(sessions:model.catalog?.sessions ?? [],search:search,machine:host,selected:{_ in false},open:{path.append($0)})
                    }
                    if model.catalog != nil && groups.isEmpty {
                        ContentUnavailableView("没有匹配的会话", systemImage: "bubble.left.and.text.bubble.right")
                    } else if model.catalog == nil && model.issue == nil { ProgressView("正在读取开发机会话").padding() }
                }.padding(.horizontal, 12).padding(.bottom)
            }.scrollDismissesKeyboard(.interactively).refreshable { await model.refresh() }
        }.background(DeskInk.paper(scheme)).toolbar(.hidden, for: .navigationBar)
    }
}
