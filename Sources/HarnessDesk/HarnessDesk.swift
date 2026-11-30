import SwiftUI
import AppKit

struct Session: Decodable, Hashable, LibrarySession {
    static let supportedAgents = ["Codex", "DeepSeek Harness", "Claude Code", "Antigravity"]
    let host, agent, id, title, project: String
    let updated: Double
    let archived, subagent: Bool?
    var key: String { [host, agent, id].joined(separator: "\u{1f}") }
    var machine: String { host == "local" ? "本机" : host }
    var folder: String { project.isEmpty ? "无项目" : URL(fileURLWithPath: project).lastPathComponent }
    var canControl: Bool { (agent == "Codex" && host != "local") || agent == "DeepSeek Harness" }
}
struct Index: Decodable { let sessions: [Session]; let warnings, online: [String] }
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
    @Published var creationNotice: String?
    @Published var online: [String] = []
    private var awaitingIndex: [String: Session] = [:]
    @Published var loading = false
    @Published var selected: Session?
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
    func openCreated(host: String, agent: String, id: String, project: String, title: String) async {
        let session = Session(host: host, agent: agent, id: id, title: title, project: project,
                              updated: Date().timeIntervalSince1970 * 1000, archived: false, subagent: false)
        awaitingIndex[session.key] = session
        if !sessions.contains(where: { $0.key == session.key }) { sessions.insert(session, at: 0) }
        selected = session
        await refresh()
        if selected?.key == session.key { selected = sessions.first { $0.key == session.key } ?? session }
    }
    func refresh() async {
        guard !loading else { return }
        loading = true; defer { loading = false }
        let currentHosts = hosts
        do {
            let result: Index = try await Worker.call(currentHosts.flatMap { ["--host",$0] } + ["list"])
            for session in result.sessions { awaitingIndex[session.key] = nil }
            sessions = (result.sessions + awaitingIndex.values).sorted { $0.updated > $1.updated }
            warnings = result.warnings; online = result.online
        } catch { warnings = [error.localizedDescription] }
        if currentHosts != hosts { Task { await Task.yield(); await refresh() } }
    }
}

struct Conversation: View {
    let session: Session
    let sidebarVisible: Bool
    let toggleSidebar: () -> Void
    let toggleChanges: () -> Void
    @Environment(\.colorScheme) private var scheme
    @State private var events: [Event] = []
    @State private var total=0
    @State private var before: Int?
    @State private var pageStart=0
    @State private var owner: Owner?
    @State private var usage: Usage?
    @State private var metrics: SessionMetrics?
    @State private var nativeInfo: NativeInfo?
    @State private var goal: NativeGoal?
    @State private var quota: NativeQuota?
    @State private var settingsOpen = false
    @State private var infoIssue = ""
    @State private var options = TurnOptions()
    @State private var images = [DraftImage]()
    @State private var showingUsage = false
    @State private var loading=true
    @State private var draft=""
    @State private var sending=false
    @State private var feedback=""
    @State private var trouble=""
    @State private var ownerError=""
    @State private var historyRequest = 0
    @State private var sourceRevision: String?
    @State private var revision=0
    @State private var following=true
    private var args:[String] { ["--host",session.host] }
    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            WorkspaceHeader(sidebarVisible: sidebarVisible, title: session.shortTitle,
                            context: [session.machine, session.folder].joined(separator: "  /  "),
                            toggleSidebar: toggleSidebar) {
                Button(action:toggleChanges) { Image(systemName:"point.3.connected.trianglepath.dotted") }
                    .buttonStyle(ChromeIconStyle()).help("查看 Git 变更").accessibilityLabel("查看 Git 变更")
                Button { showingUsage.toggle() } label: { Image(systemName: "sidebar.right") }
                    .buttonStyle(ChromeIconStyle()).help("会话详情").accessibilityLabel("会话详情")
                    .popover(isPresented: $showingUsage) {
                        SessionDetails(machine: session.machine, project: session.project, agent: session.agent,
                                       status: connectionStatus, usage: usage, info: nativeInfo, goal: goal, quota: quota, issue: infoIssue, contextReading: metrics?.context)
                            .frame(width: 350).task { await loadInfo() }
                    }
            }
            if loading { ProgressView().padding() }
            if !trouble.isEmpty { Text(trouble).foregroundStyle(.orange).font(.caption).padding(8) }
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVStack(alignment:.leading,spacing:18) {
                        if total>events.count {
                            HStack {
                                if pageStart>0 { Button("更早的消息"){before=pageStart;Task{await loadHistory()}} }
                                Text("\(pageStart+1)–\(pageStart+events.count) / \(total)").font(.caption.monospacedDigit())
                                if before != nil { Button("回到最新"){before=nil;Task{await loadHistory()}} }
                            }.buttonStyle(.borderless).foregroundStyle(DeskInk.jade)
                        }
                        TranscriptView(events: events, start: pageStart, agent: session.agent)
                        Color.clear.frame(height:1).id("bottom")
                            .onAppear { following = true }.onDisappear { following = false }
                    }.padding(.vertical, 24).frame(maxWidth: MacChrome.readingWidth)
                        .padding(.horizontal, 24)
                        .frame(maxWidth: .infinity)
                }.overlay {
                    if !loading && events.isEmpty && trouble.isEmpty {
                        VStack(spacing: 10) {
                            AgentMark(agent: session.agent, size: 48)
                            Text(session.canControl && owner?.connected == true ? "开始对话" : "暂无消息")
                                .font(.system(size: 22, weight: .semibold))
                            Text([session.agent, session.folder].joined(separator: "  ·  "))
                                .font(.callout).foregroundStyle(.secondary)
                        }.padding()
                    }
                }.onChange(of:revision) { _ in
                    if before == nil && (following || revision == 1) { scroll.scrollTo("bottom",anchor:.bottom) }
                }
            }
            if session.canControl {
                VStack(alignment: .leading, spacing: 9) {
                    if !images.isEmpty {
                        HStack { ForEach(images) { image in Button { images.removeAll { $0.id == image.id } } label: {
                            Label(image.name, systemImage: "xmark.circle").lineLimit(1)
                        }.disabled(sending) } }
                    }
                    if let owner, owner.connected || owner.canQueue == true && session.archived != true && session.subagent != true {
                        TextField("发消息给 " + session.agent, text: $draft, axis: .vertical)
                            .textFieldStyle(.plain).font(.body).lineLimit(1...6).padding(.top, 3)
                        HStack(spacing: 8) {
                            if owner.connected {
                                Button { chooseImages() } label: { Image(systemName:"paperclip") }.buttonStyle(ChromeIconStyle()).help("添加图片").accessibilityLabel("添加图片").disabled(sending)
                            }
                            Text(connectionStatus).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            Spacer(minLength: 2)
                            if owner.connected {
                                Button { settingsOpen = true } label: {
                                    HStack(spacing:4) {
                                        if options.serviceTier != nil && options.serviceTier != "__standard" { Image(systemName:"bolt.fill") }
                                        let choice=nativeInfo.flatMap { options.selected(in:$0) }
                                        Text(choice?.label ?? options.model ?? nativeInfo?.model ?? "模型设置").lineLimit(1)
                                        if let info=nativeInfo, let effort=options.effectiveEffort(info,choice) {
                                            Text(TurnOptions.name(effort)).foregroundStyle(.secondary)
                                        }
                                        Image(systemName:"chevron.up.chevron.down").font(.system(size:8))
                                    }.font(.system(size:11)).padding(.horizontal,6).frame(height:26).contentShape(Rectangle())
                                }.buttonStyle(.plain).help("下一轮模型、思考强度和速度").accessibilityLabel("下一轮设置").disabled(owner.running || sending)
                                 .popover(isPresented:$settingsOpen,arrowEdge:.top) {
                                    Group {
                                        if let nativeInfo { TurnSettings(info:nativeInfo,host:session.host,options:$options) }
                                        else if !infoIssue.isEmpty { Text(infoIssue).padding() }
                                        else { ProgressView("读取原生模型目录").padding() }
                                    }.task { await loadInfo() }
                                }
                            }
                            let available = !sending && (!draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || (owner.connected && !images.isEmpty))
                            if owner.running && session.agent == "DeepSeek Harness" {
                                Button("排到下一轮") { Task { await send("send") } }.disabled(!available)
                            }
                            let op = !owner.connected ? "queue" : owner.running ? "steer" : "send"
                            let label = op == "queue" ? "加入队列" : op == "steer" ? "引导当前轮" : "发送"
                            Button { Task { await send(op, turn: op == "steer" ? owner.turn : nil) } } label: {
                                Image(systemName: op == "steer" ? "arrow.turn.up.right" : "arrow.up")
                            }.buttonStyle(SendCircleStyle()).keyboardShortcut(.return, modifiers: .command)
                                .accessibilityLabel(label).help(label + " (⌘↩)")
                                .disabled(!available || (op == "steer" && session.agent == "Codex" && owner.turn == nil))
                        }
                    } else {
                        Label(connectionStatus, systemImage: "bubble.left").font(.caption).foregroundStyle(.secondary)
                    }
                    if !feedback.isEmpty { Text(feedback).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                }.padding(.horizontal, 14).padding(.vertical, 11)
                    .frame(maxWidth: MacChrome.readingWidth, alignment: .leading)
                    .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(MacChrome.outline, lineWidth: 1).allowsHitTesting(false) }
                    .shadow(color: .black.opacity(scheme == .dark ? 0.20 : 0.075), radius: 6, y: 2)
                    .padding(.horizontal, 24).padding(.top, 6).frame(maxWidth: .infinity)
            }
            ConversationStatusBar(metrics: metrics, loading: loading)
                .frame(maxWidth: MacChrome.readingWidth)
                .padding(.horizontal, 24).padding(.top, 4).padding(.bottom, 6)
                .frame(maxWidth: .infinity)
        }.environment(\.sessionImage) { ref in
            if let native = ref.nativeId { return try await Worker.call(args+["attachment",session.agent,session.id,native]) }
            return try await Worker.call(args+["image",session.agent,session.id,String(ref.index),String(ref.part)])
        }.task(id:owner?.connected) { if owner?.connected == true { await loadInfo() } }
        .task {
            while !Task.isCancelled {
                await refresh(waitForChange: true)
                let delay:UInt64 = sourceRevision != nil && before == nil && trouble.isEmpty ? 100_000_000 : 3_000_000_000
                do {try await Task.sleep(nanoseconds:delay)} catch {return}
            }
        }
    }
    private var connectionStatus: String {
        if !session.canControl { return "仅查看历史" }
        if !ownerError.isEmpty { return ownerError }
        if let owner, owner.connected { return owner.running ? "正在回复" : "已连接" }
        return owner?.detail ?? "正在检查实时连接"
    }
    func refresh(waitForChange: Bool = false) async {
        async let history: Void = loadHistory(waitForChange: waitForChange)
        if session.canControl {
            do { let value:Owner = try await Worker.call(args+["status",session.agent,session.id]); owner=value;ownerError="" }
            catch { owner=nil;ownerError=error.localizedDescription }
        }
        await history
    }
    func loadHistory(waitForChange: Bool = false) async {
        historyRequest+=1
        let request=historyRequest
        defer {if request==historyRequest {loading=false}}
        do {
            let cursor=before
            let paging=cursor.map { ["--before",String($0)] } ?? []
            let watch=waitForChange && cursor==nil ? (sourceRevision.map { ["--after",$0] } ?? []) : []
            let h:History=try await Worker.call(args+["history",session.agent,session.id]+paging+watch)
            guard request==historyRequest, cursor==before, !Task.isCancelled else { return }
            sourceRevision=h.revision
            pageStart=h.start
            if events != h.items { events=h.items;revision+=1 }
            total=h.total;usage=h.usage;metrics=h.metrics;goal=h.goal;quota=h.quota;trouble=""
        } catch { if request==historyRequest && !Task.isCancelled {trouble=error.localizedDescription} }
    }
    private func loadInfo() async {
        do { let value: NativeInfo = try await Worker.call(args+["info",session.agent,session.id])
            if !Task.isCancelled { nativeInfo=value; infoIssue="" }
        } catch { if !Task.isCancelled { infoIssue=error.localizedDescription } }
    }
    private func chooseImages() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes=[.png,.jpeg,.gif,.webP]; panel.allowsMultipleSelection=true
        guard panel.runModal() == .OK else { return }
        do {
            let next = images + (try panel.urls.map(DraftImage.read))
            guard next.count <= 4, next.reduce(0,{ $0 + $1.data.count }) <= 8*1024*1024 else { throw ClientError.message("最多四张图片，合计 6 MiB") }
            images=next
        } catch { feedback=error.localizedDescription }
    }
    func send(_ op:String, turn:String? = nil) async {
        guard !sending else { return }
        let text=draft
        sending=true;defer {sending=false}
        do {
            let target = turn.map { ["--turn-id",$0] } ?? []
            let structured = op != "queue"
            guard structured || images.isEmpty && options == TurnOptions() else { throw ClientError.message("队列仅接收文本") }
            let opts = op == "send" && options != TurnOptions() && owner?.running != true ? options : nil
            let input = structured ? String(decoding: try JSONEncoder().encode(TurnInput(text:text,images:images,options:opts)),as:UTF8.self) : text
            let r:Receipt=try await Worker.call(args+[op,session.agent,session.id]+target+(structured ? ["--structured"] : []),input:input)
            if r.accepted { images.removeAll(); if opts != nil { options=TurnOptions(); await loadInfo() } }
            if r.accepted { if draft==text { draft="" };feedback=op=="queue" ? "已加入 Codex 原生队列" : (op=="steer" ? "原生服务已接收引导":"原生服务已接收消息") }
        } catch {feedback=error.localizedDescription}
    }
}

@main struct HarnessDeskApp: App {
    init() {
        NSApplication.shared.setActivationPolicy(.regular)
        let args = CommandLine.arguments
        if let index = args.firstIndex(of: "--import-phone-pairing"), index + 1 < args.count {
            do { try MacPairing.save(String(contentsOfFile: args[index + 1], encoding: .utf8)) }
            catch { NSLog("无法导入手机配对文件：%@", error.localizedDescription) }
        }
    }
    var body: some Scene {
        WindowGroup("HarnessDesk") { WorkspaceView() }
            .windowStyle(.hiddenTitleBar)
            .windowToolbarStyle(.unified(showsTitle: false))
            .defaultSize(width: 1180, height: 740)
    }
}
