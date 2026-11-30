import SwiftUI
import AppKit

private let accent = Color(red: 0.40, green: 0.85, blue: 0.74)
private let base = Color(red: 0.065, green: 0.078, blue: 0.086)
private let surface = Color(red: 0.093, green: 0.11, blue: 0.12)
private let line = Color.white.opacity(0.09)

struct Session: Decodable, Hashable {
    let host, agent, id, title, project: String
    let updated: Double
    let archived: Bool?
    var key: String { [host, agent, id].joined(separator: "\u{1f}") }
    var machine: String { host == "local" ? "本机" : host }
    var folder: String { project.isEmpty ? "无项目" : URL(fileURLWithPath: project).lastPathComponent }
    var canControl: Bool { agent == "Codex" || agent == "DeepSeek Harness" }
}
struct Index: Decodable { let sessions: [Session]; let warnings, online: [String] }
struct Event: Decodable, Hashable { let kind, text: String; let truncated: Bool }
struct Usage: Decodable {
    let prompt, output, cached, window, fresh: Int?
    var description: String {
        var parts = [String]()
        if let prompt { parts.append("输入 " + prompt.formatted()) }
        else if let fresh { parts.append("未缓存输入 " + fresh.formatted()) }
        if let output { parts.append("输出 " + output.formatted()) }
        if let cached, let prompt, prompt > 0, cached <= prompt {
            parts.append("缓存命中 " + (Double(cached) / Double(prompt)).formatted(.percent.precision(.fractionLength(1))))
        } else if let cached { parts.append("缓存读取 " + cached.formatted()) }
        if let window { parts.append("上下文窗口 " + window.formatted()) }
        return parts.joined(separator:"  ·  ")
    }
}
struct History: Decodable { let items: [Event]; let total, start: Int; let usage: Usage? }
struct Owner: Decodable { let connected, running: Bool; let detail, turn: String? }
struct Receipt: Decodable { let accepted: Bool }
enum GroupBy: String, CaseIterable { case machine = "开发机", project = "项目", agent = "Agent" }
enum ClientError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let m) = self { return m }; return nil }
}

enum Worker {
    static func call<T: Decodable>(_ args: [String], input: String = "") async throws -> T {
        let folder = Bundle.main.resourceURL?.appendingPathComponent("Engine")
        let packaged = folder?.appendingPathComponent("hdesk.py")
        let script: URL
        if let packaged, FileManager.default.fileExists(atPath: packaged.path) { script = packaged }
        else { script = Bundle.module.bundleURL.appendingPathComponent("Resources/hdesk.py") }
        return try await Task.detached {
            let p = Process(), out = Pipe(), stdin = Pipe()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            p.arguments = [script.path] + args
            p.standardOutput = out; p.standardError = out; p.standardInput = stdin
            try p.run()
            try stdin.fileHandleForWriting.write(contentsOf: Data(input.utf8))
            try stdin.fileHandleForWriting.close()
            let data = out.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            guard p.terminationStatus == 0 else {
                throw ClientError.message(String(decoding: data.suffix(1300), as: UTF8.self))
            }
            return try JSONDecoder().decode(T.self, from: data)
        }.value
    }
}

@MainActor final class Desk: ObservableObject {
    @Published var hosts: [String] = UserDefaults.standard.stringArray(forKey: "hosts") ?? ["local"]
    @Published var sessions: [Session] = []
    @Published var warnings: [String] = []
    @Published var online: [String] = []
    @Published var loading = false
    @Published var selected: Session?
    @Published var grouping: GroupBy = .machine
    @Published var filter: String?
    @Published var search = ""

    init() {
        let args = CommandLine.arguments
        if let i = args.firstIndex(of:"--ssh"), i+1 < args.count { add(args[i+1]) }
    }
    func add(_ host: String) {
        let name = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard name.range(of:"^[A-Za-z0-9][A-Za-z0-9_@.-]*$",options:.regularExpression) != nil else {
            warnings = ["请输入 ~/.ssh/config 中的主机别名"]; return
        }
        if !hosts.contains(name) { hosts.append(name); UserDefaults.standard.set(hosts,forKey:"hosts") }
    }
    func refresh() async {
        guard !loading else { return }
        loading = true; defer { loading = false }
        let currentHosts = hosts
        do {
            let result: Index = try await Worker.call(currentHosts.flatMap { ["--host",$0] } + ["list"])
            sessions = result.sessions; warnings = result.warnings; online = result.online
        } catch { warnings = [error.localizedDescription] }
        if currentHosts != hosts { Task { await Task.yield(); await refresh() } }
    }
    func group(_ session: Session) -> String {
        switch grouping {
        case .machine: return session.machine
        case .agent: return session.agent
        case .project: return session.machine + " · " + (session.project.isEmpty ? "无项目" : session.project)
        }
    }
    var shown: [Session] {
        sessions.filter { s in (filter == nil || group(s)==filter) &&
            (search.isEmpty || [s.title,s.project,s.agent,s.machine].contains { $0.localizedCaseInsensitiveContains(search) }) }
    }
}

private func glyph(_ agent: String) -> String {
    switch agent { case "Codex": return "terminal"; case "DeepSeek Harness": return "water.waves"
    case "Claude Code": return "sun.max"; default: return "sparkles" }
}
struct WorkspaceView: View {
    @StateObject private var store = Desk()
    @State private var adding = false
    @State private var alias = ""
    var body: some View {
        HSplitView {
            VStack(alignment:.leading, spacing:18) {
                HStack(spacing:9) {
                    Image(systemName:"square.stack.3d.up.fill").foregroundStyle(accent)
                    Text("HarnessDesk").font(.system(size:19,weight:.semibold))
                }.padding(.top,14)
                Picker("分组",selection:$store.grouping) {
                    ForEach(GroupBy.allCases,id:\.self) { Text($0.rawValue).tag($0) }
                }.pickerStyle(.segmented).labelsHidden().onChange(of:store.grouping) { _ in store.filter=nil }
                let groups = Dictionary(grouping:store.sessions,by:store.group)
                ScrollView {
                    VStack(alignment:.leading,spacing:3) {
                        groupButton("全部会话",key:nil,count:store.sessions.count)
                        ForEach(groups.keys.sorted(),id:\.self) { key in groupButton(key,key:key,count:groups[key]?.count ?? 0) }
                    }
                }
                Spacer()
                Divider()
                Button { adding = true } label: { Label("连接 SSH 主机",systemImage:"plus") }
                    .buttonStyle(.plain)
                Text("已连接 \(store.online.count) / \(store.hosts.count) 台").font(.caption).foregroundStyle(.secondary)
            }.padding(14).frame(minWidth:185,idealWidth:212,maxWidth:320).background(base)
            VStack(alignment:.leading,spacing:0) {
                HStack {
                    Text(store.grouping == .project && store.filter != nil ? "项目会话" : store.filter ?? "全部会话").lineLimit(1)
                        .font(.headline)
                    Spacer()
                    Button { Task { await store.refresh() } } label: { Image(systemName:"arrow.clockwise") }
                        .disabled(store.loading).buttonStyle(.plain).help("刷新主机索引")
                }.padding(14)
                TextField("搜索标题、项目或 Agent",text:$store.search).textFieldStyle(.roundedBorder).padding(.horizontal,12).padding(.bottom,10)
                Divider()
                if store.loading { ProgressView().controlSize(.small).padding(8) }
                if !store.warnings.isEmpty { Text(store.warnings.joined(separator:"\n")).font(.caption).foregroundStyle(.orange).padding(8).textSelection(.enabled) }
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:0) {
                        ForEach(store.shown,id:\.key) { s in
                            Button { store.selected=s } label: {
                                VStack(alignment:.leading,spacing:6) {
                                    HStack {
                                        Image(systemName:glyph(s.agent)).foregroundStyle(accent)
                                        Text(s.agent).font(.caption.weight(.semibold))
                                        Spacer()
                                        if s.archived == true { Image(systemName:"archivebox").help("已归档") }
                                    }.foregroundStyle(.secondary)
                                    Text(s.title).font(.system(size:13,weight:.medium)).lineLimit(2).multilineTextAlignment(.leading)
                                    Text(s.machine+"  ·  "+s.folder).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }.frame(maxWidth:.infinity,alignment:.leading).padding(12)
                                    .background(store.selected?.key==s.key ? accent.opacity(0.12):Color.clear)
                            }.buttonStyle(.plain)
                            Divider()
                        }
                    }
                }
            }.frame(minWidth:225,idealWidth:290,maxWidth:480).background(surface)
            Group {
                if let s = store.selected { Conversation(session:s).id(s.key) }
                else {
                    VStack(spacing:12) {
                        Image(systemName:"text.bubble").font(.system(size:32,weight:.light)).foregroundStyle(accent)
                        Text("选择一条会话").font(.title3)
                    }.frame(maxWidth:.infinity,maxHeight:.infinity)
                }
            }.frame(minWidth:360).background(base)
        }.frame(minWidth:800,minHeight:480).preferredColorScheme(.dark).tint(accent)
        .task { await store.refresh() }
        .sheet(isPresented:$adding) {
            VStack(alignment:.leading,spacing:16) {
                Text("连接 SSH 主机").font(.title2.bold())
                TextField("SSH 配置中的主机别名",text:$alias)
                HStack { Spacer(); Button("取消"){adding=false};Button("连接"){store.add(alias);adding=false;alias="";Task{await store.refresh()}}.disabled(alias.isEmpty) }
            }.padding(24).frame(width:380)
        }
    }
    func groupButton(_ title:String,key:String?,count:Int) -> some View {
        Button { store.filter=key } label: {
            HStack { Text(title).lineLimit(2).truncationMode(.middle);Spacer();Text("\(count)").monospacedDigit().foregroundStyle(.secondary) }
                .font(.callout).padding(8).contentShape(Rectangle()).background(store.filter==key ? accent.opacity(0.14):Color.clear)
                .cornerRadius(5)
        }.buttonStyle(.plain).help(title)
    }
}

struct Conversation: View {
    let session: Session
    @State private var events: [Event] = []
    @State private var total=0
    @State private var before: Int?
    @State private var pageStart=0
    @State private var owner: Owner?
    @State private var usage: Usage?
    @State private var loading=true
    @State private var draft=""
    @State private var sending=false
    @State private var feedback=""
    @State private var trouble=""
    @State private var ownerError=""
    @State private var revision=0
    private var args:[String] { ["--host",session.host] }
    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            VStack(alignment:.leading,spacing:6) {
                Label(session.agent+"   /   "+session.machine,systemImage:glyph(session.agent)).font(.caption.monospaced()).foregroundStyle(accent)
                Text(session.title).font(.title3.weight(.semibold)).lineLimit(2)
                Text(session.project).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                if let usage {
                    Text("最近一次用量  ·  " + usage.description).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        .help("原生记录最近一次上报的 token 用量，缓存命中率按已缓存输入除以总输入计算。")
                }
            }.padding(16)
            Divider()
            if loading { ProgressView().padding() }
            if !trouble.isEmpty { Text(trouble).foregroundStyle(.orange).font(.caption).padding(8) }
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:12) {
                        if total>events.count {
                            HStack {
                                if pageStart>0 { Button("更早的消息"){before=pageStart;Task{await loadHistory()}} }
                                Text("\(pageStart+1)–\(pageStart+events.count) / \(total)").font(.caption.monospacedDigit())
                                if before != nil { Button("回到最新"){before=nil;Task{await loadHistory()}} }
                            }.buttonStyle(.borderless).foregroundStyle(accent)
                        }
                        ForEach(events.indices,id:\.self) { i in
                            let e=events[i]
                            VStack(alignment:.leading,spacing:5) {
                                Text(["user":"你","assistant":session.agent,"tool":"工具","summary":"思考摘要","attachment":"附件"][e.kind] ?? e.kind)
                                    .font(.caption.weight(.semibold)).foregroundStyle(e.kind=="user" ? accent : .secondary)
                                Text(e.text).font(e.kind=="tool" ? .system(size:12,design:.monospaced):.body)
                                    .textSelection(.enabled).fixedSize(horizontal:false,vertical:true)
                                if e.truncated { Text("内容已截断").font(.caption).foregroundStyle(.secondary) }
                            }.padding(12).frame(maxWidth:.infinity,alignment:.leading)
                                .background(e.kind=="user" ? accent.opacity(0.07):surface).cornerRadius(7)
                        }
                        if !loading && events.isEmpty && trouble.isEmpty { Text("此记录中暂无可展示的消息").foregroundStyle(.secondary) }
                        Color.clear.frame(height:1).id("bottom")
                    }.padding(16)
                }.onChange(of:revision) { _ in scroll.scrollTo("bottom",anchor:.bottom) }
            }
            if session.canControl {
                Divider()
                VStack(alignment:.leading,spacing:8) {
                    if let o=owner, o.connected {
                        TextField("发消息给 "+session.agent,text:$draft,axis:.vertical).lineLimit(1...5).textFieldStyle(.roundedBorder)
                        HStack {
                            Circle().fill(accent).frame(width:6,height:6)
                            Text(o.running ? "原生会话正在工作" : "已连接原生会话").font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            if o.running && (session.agent != "Codex" || o.turn != nil) {
                                Button("引导当前轮"){Task{await send("steer", turn:o.turn)}}
                            }
                            if !o.running || session.agent=="DeepSeek Harness" {
                                Button(o.running ? "排到下一轮":"发送"){Task{await send("send")}}.buttonStyle(.borderedProminent)
                            }
                        }.disabled(sending || draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                    } else { Text(ownerError.isEmpty ? (owner?.detail ?? "正在检查原生连接…"):ownerError).font(.caption).foregroundStyle(.secondary) }
                    if !feedback.isEmpty { Text(feedback).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                }.padding(12)
            }
        }.task {
            while !Task.isCancelled {
                await refresh()
                do {try await Task.sleep(nanoseconds:3_000_000_000)} catch {return}
            }
        }
    }
    func refresh() async {
        async let history: Void = loadHistory()
        if session.canControl {
            do { let value:Owner = try await Worker.call(args+["status",session.agent,session.id]); owner=value;ownerError="" }
            catch { owner=nil;ownerError=error.localizedDescription }
        }
        await history
    }
    func loadHistory() async {
        defer {loading=false}
        do {
            let cursor=before
            let paging=cursor.map { ["--before",String($0)] } ?? []
            let h:History=try await Worker.call(args+["history",session.agent,session.id]+paging)
            guard cursor==before else { return }
            pageStart=h.start
            if events != h.items { events=h.items;revision+=1 }
            total=h.total;usage=h.usage;trouble=""
        } catch { trouble=error.localizedDescription }
    }
    func send(_ op:String, turn:String? = nil) async {
        guard !sending else { return }
        let text=draft
        sending=true;defer {sending=false}
        do {
            let target = turn.map { ["--turn-id",$0] } ?? []
            let r:Receipt=try await Worker.call(args+[op,session.agent,session.id]+target,input:text)
            if r.accepted { if draft==text { draft="" };feedback=op=="steer" ? "原生服务已接收引导":"原生服务已接收消息" }
        } catch {feedback=error.localizedDescription}
    }
}

@main struct HarnessDeskApp: App {
    init() { NSApplication.shared.setActivationPolicy(.regular) }
    var body: some Scene {
        WindowGroup("HarnessDesk") { WorkspaceView() }.defaultSize(width:1180,height:740)
    }
}
