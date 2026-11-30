import SwiftUI
import AppKit

struct Session: Decodable, Hashable, LibrarySession {
    let host, agent, id, title, project: String
    let updated: Double
    let archived, subagent: Bool?
    var key: String { [host, agent, id].joined(separator: "\u{1f}") }
    var machine: String { host == "local" ? "本机" : host }
    var folder: String { project.isEmpty ? "无项目" : URL(fileURLWithPath: project).lastPathComponent }
    var canControl: Bool { agent == "Codex" || agent == "DeepSeek Harness" }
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
    @Published var online: [String] = []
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
}

struct Conversation: View {
    let session: Session
    @Environment(\.colorScheme) private var scheme
    @State private var events: [Event] = []
    @State private var total=0
    @State private var before: Int?
    @State private var pageStart=0
    @State private var owner: Owner?
    @State private var usage: Usage?
    @State private var showingUsage = false
    @State private var loading=true
    @State private var draft=""
    @State private var sending=false
    @State private var feedback=""
    @State private var trouble=""
    @State private var ownerError=""
    @State private var revision=0
    @State private var following=true
    private var args:[String] { ["--host",session.host] }
    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            HStack(spacing: 12) {
                AgentMark(agent: session.agent, size: 36)
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: session.shortTitle).font(.title3.weight(.semibold)).lineLimit(1)
                    Text([session.machine, session.agent, session.folder].joined(separator: "  /  "))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1).help(session.project)
                }
                Spacer()
                if let usage, !usage.description.isEmpty {
                    Button { showingUsage.toggle() } label: { Label("用量", systemImage: "chart.bar") }
                        .buttonStyle(.borderless).help(usage.description)
                        .popover(isPresented: $showingUsage) {
                            VStack(alignment: .leading, spacing: 7) {
                                Text("最近一次用量").font(.headline)
                                Text(usage.description).font(.callout.monospacedDigit()).textSelection(.enabled)
                            }.padding(16).frame(maxWidth: 360)
                        }
                }
            }.padding(.horizontal, 22).padding(.vertical, 14)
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
                            }.buttonStyle(.borderless).foregroundStyle(DeskInk.jade)
                        }
                        TranscriptView(events: events, start: pageStart, agent: session.agent)
                        if !loading && events.isEmpty && trouble.isEmpty { Text("此记录中暂无可展示的消息").foregroundStyle(.secondary) }
                        Color.clear.frame(height:1).id("bottom")
                            .onAppear { following = true }.onDisappear { following = false }
                    }.padding(.horizontal, 22).padding(.vertical, 16).frame(maxWidth: 820)
                        .frame(maxWidth: .infinity)
                }.onChange(of:revision) { _ in
                    if before == nil && (following || revision == 1) { scroll.scrollTo("bottom",anchor:.bottom) }
                }
            }
            if session.canControl {
                Divider()
                VStack(alignment:.leading,spacing:8) {
                    if let o=owner, o.connected {
                        TextField("发消息给 "+session.agent,text:$draft,axis:.vertical).lineLimit(2...6).textFieldStyle(.plain)
                        HStack {
                            Circle().fill(DeskInk.jade).frame(width:6,height:6)
                            Text(o.running ? "原生会话正在工作" : "已连接原生会话").font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            if o.running && (session.agent != "Codex" || o.turn != nil) {
                                Button("引导当前轮"){Task{await send("steer", turn:o.turn)}}
                            }
                            if !o.running || session.agent=="DeepSeek Harness" {
                                Button(o.running ? "排到下一轮":"发送"){Task{await send("send")}}.buttonStyle(.borderedProminent)
                            }
                        }.disabled(sending || draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                    } else if let owner {
                        let canQueue = owner.canQueue == true && session.archived != true && session.subagent != true
                        Label(canQueue ? "等待 Codex 接入" : "历史会话", systemImage: canQueue ? "clock" : "book")
                            .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        Text(owner.detail ?? "实时连接暂不可用。").font(.caption).foregroundStyle(.secondary)
                        if canQueue {
                            TextField("为这条会话留言…", text:$draft, axis:.vertical).lineLimit(2...6).textFieldStyle(.plain)
                            HStack {
                                Text("消息保存在原生队列，处理时间由 Codex 决定。").font(.caption).foregroundStyle(.secondary)
                                Spacer()
                                Button("加入 Codex 队列") { Task { await send("queue") } }
                                    .disabled(sending || draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
                            }
                        }
                    } else {
                        Text(ownerError.isEmpty ? "正在检查原生连接…" : ownerError).font(.caption).foregroundStyle(.secondary)
                    }
                    if !feedback.isEmpty { Text(feedback).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
                }.padding(14)
                    .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 16))
                    .overlay(RoundedRectangle(cornerRadius: 16).stroke(DeskInk.edge))
                    .padding(.horizontal, 15).padding(.vertical, 10)
                    .frame(maxWidth: 820).frame(maxWidth: .infinity)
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
        WindowGroup("HarnessDesk") { WorkspaceView() }.defaultSize(width:1180,height:740)
    }
}
