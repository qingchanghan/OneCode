import SwiftUI
import AppKit

struct Session: Codable, Hashable, LibrarySession {
    static let supportedAgents = ["Codex", "DeepSeek Harness", "Claude Code", "Antigravity"]
    let host, agent, id, title, project: String
    let updated: Double
    let archived, subagent: Bool?
    var key: String { [host, agent, id].joined(separator: "\u{1f}") }
    var machine: String { host == "local" ? "本机" : host }
    var folder: String { project.isEmpty ? "无项目" : URL(fileURLWithPath: project).lastPathComponent }
    /// Created but never used; the reader titles these "新会话（尚无消息）".
    var isEmpty: Bool { title.hasPrefix("新会话（尚无消息）") }
    /// Claude Code and Antigravity continue through their CLIs (one turn at a time, no steering).
    var canControl: Bool { (agent == "Codex" && host != "local") || ["DeepSeek Harness", "Claude Code", "Antigravity"].contains(agent) }
    var canSteer: Bool { agent == "Codex" || agent == "DeepSeek Harness" }
}
struct Index: Decodable { let sessions: [Session]; let warnings, online: [String] }
enum ClientError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let m) = self { return m }; return nil }
}

enum Worker {
    static func call<T: Decodable>(_ args: [String], input: String = "") async throws -> T {
        if ProcessInfo.processInfo.environment["ONECODE_NO_DAEMON"] != "1",
           let data = try await HostConnectionPool.shared.call(args: args, input: input) {
            return try JSONDecoder().decode(T.self, from: data)
        }
        let folder = Bundle.main.resourceURL?.appendingPathComponent("Engine")
        let packaged = folder?.appendingPathComponent("hdesk.py")
        let script: URL
        if let packaged, FileManager.default.fileExists(atPath: packaged.path) { script = packaged }
        else { script = Bundle.module.bundleURL.appendingPathComponent("Resources/hdesk.py") }
        // Every request has a deadline: a stalled SSH link or native service must surface as an error,
        // not leave the view waiting forever ("检查连接…").
        let limit: Double = args.contains("create") ? 240 : args.contains("sync-phone-host") ? 180 : 60
        return try await Task.detached {
            let p = Process(), out = Pipe(), stdin = Pipe()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            p.arguments = [script.path] + args
            p.standardOutput = out; p.standardError = out; p.standardInput = stdin
            try p.run()
            let expired = DispatchWorkItem { if p.isRunning { p.terminate() } }
            DispatchQueue.global().asyncAfter(deadline: .now() + limit, execute: expired)
            defer { expired.cancel() }
            try stdin.fileHandleForWriting.write(contentsOf: Data(input.utf8))
            try stdin.fileHandleForWriting.close()
            let data = out.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            if p.terminationReason == .uncaughtSignal {
                throw ClientError.message("请求超时（\(Int(limit)) 秒），请检查这台机器的连接后重试")
            }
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

    /// The last index, so the sidebar is populated the moment the window opens.
    private static var snapshot: URL? {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
        return base.appendingPathComponent("OneCode", isDirectory: true).appendingPathComponent("sessions.json")
    }
    private struct Snapshot: Codable { let hosts: [String]; let sessions: [Session] }

    init() {
        let args = CommandLine.arguments
        if let i = args.firstIndex(of:"--ssh"), i+1 < args.count { add(args[i+1]) }
        if let url = Self.snapshot, let data = try? Data(contentsOf: url),
           let saved = try? JSONDecoder().decode(Snapshot.self, from: data), saved.hosts == hosts {
            sessions = saved.sessions
        }
    }
    func add(_ host: String) {
        let name = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard name.range(of:"^[A-Za-z0-9][A-Za-z0-9_@.-]*$",options:.regularExpression) != nil else {
            warnings = ["请输入 ~/.ssh/config 中的主机别名"]; return
        }
        if !hosts.contains(name) { hosts.append(name); UserDefaults.standard.set(hosts,forKey:"hosts") }
    }
    /// Renames through the native service, then updates the row in place.
    func rename(_ session: Session, to title: String) async throws {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean != session.title else { return }
        let _: Receipt = try await Worker.call(["--host", session.host, "rename", session.agent, session.id], input: clean)
        let renamed = Session(host: session.host, agent: session.agent, id: session.id, title: clean, project: session.project,
                              updated: session.updated, archived: session.archived, subagent: session.subagent)
        if let i = sessions.firstIndex(where: { $0.key == session.key }) { sessions[i] = renamed }
        if selected?.key == session.key { selected = renamed }
    }
    func remove(_ host: String) {
        guard host != "local" else { return }
        hosts.removeAll { $0 == host }; UserDefaults.standard.set(hosts, forKey: "hosts")
        sessions.removeAll { $0.host == host }; online.removeAll { $0 == host }
        if selected?.host == host { selected = sessions.first }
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
            if let url = Self.snapshot, let data = try? JSONEncoder().encode(Snapshot(hosts: currentHosts, sessions: result.sessions)) {
                try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try? data.write(to: url, options: .atomic)
            }
            RunWatcher.shared.probeRecent(sessions)
            warm(result.sessions)
        } catch { warnings = [error.localizedDescription] }
        if currentHosts != hosts { Task { await Task.yield(); await refresh() } }
    }

    private var warmed = Set<String>()
    /// After the list loads, read the most recent conversations of each machine in the background.
    /// That leaves a checkpoint on the host (so even a huge transcript opens in about half a second,
    /// on the Mac and on phones) and the page in memory (so the first click shows it at once).
    private func warm(_ list: [Session]) {
        guard !SnapshotTour.requested || ProcessInfo.processInfo.environment["ONECODE_TOUR_WARM"] != nil else { return }
        let byHost = Dictionary(grouping: list.filter { !$0.isEmpty && !warmed.contains($0.key) }, by: \.host)
        for (host, rows) in byHost {
            let recent = Array(rows.sorted { $0.updated > $1.updated }.prefix(25))
            recent.forEach { warmed.insert($0.key) }
            Task.detached(priority: .background) {
                for session in recent {
                    guard let page: History = try? await Worker.call(["--host", host, "history", session.agent, session.id]) else { continue }
                    if !ConversationCache.shared.has(session.key) { ConversationCache.shared.store(session.key, history: page) }
                }
            }
        }
    }
}

/// Latest page, connection state and model catalog of recently viewed
/// conversations. Switching back renders the cached page at once while the
/// native reader confirms or replaces it in the background.
final class ConversationCache: @unchecked Sendable {
    struct Entry { var history: History; var owner: Owner?; var info: NativeInfo?; var stamp: Date }
    static let shared = ConversationCache()
    private let lock = NSLock()
    private var entries = [String: Entry]()
    func has(_ key: String) -> Bool { lock.lock(); defer { lock.unlock() }; return entries[key] != nil }
    private var recency = [String]()
    private var pending = Set<String>()
    private let limit = 48

    private func locked<T>(_ body: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return body() }
    func entry(_ key: String) -> Entry? { locked { entries[key] } }
    func store(_ key: String, history: History) {
        locked {
            var entry = entries[key] ?? Entry(history: history, owner: nil, info: nil, stamp: Date())
            entry.history = history; entry.stamp = Date()
            entries[key] = entry; touch(key)
        }
        // Pre-parse the newest visible Markdown replies and recent tool commands off the main thread
        // so switching into this conversation paints immediately without Foundation Markdown jank.
        let replies = Array(history.items.filter { $0.kind == "assistant" }.suffix(14))
        let tools = Array(history.items.filter { $0.command != nil }.suffix(40))
        Task.detached(priority: .utility) {
            for e in replies {
                let blocks = Markdown.blocks(e.text)
                for block in blocks {
                    switch block {
                    case .paragraph(let t), .heading(_, let t): _ = Markdown.inline(t)
                    case .list(_, _, let items):
                        for item in items {
                            for b in item.blocks {
                                if case .paragraph(let t) = b { _ = Markdown.inline(t) }
                            }
                        }
                    case .table(let h, _, let rows):
                        for cell in h { _ = Markdown.inline(cell) }
                        for row in rows { for cell in row { _ = Markdown.inline(cell) } }
                    default: break
                    }
                }
            }
            for e in tools {
                if let cmd = e.command, !cmd.isEmpty { _ = ToolCommand.parse(cmd, fallbackSubject: e.subject) }
            }
        }
    }
    func store(_ key: String, owner: Owner?) { locked { entries[key]?.owner = owner } }
    func store(_ key: String, info: NativeInfo) { locked { entries[key]?.info = info } }
    private func touch(_ key: String) {
        recency.removeAll { $0 == key }; recency.append(key)
        while recency.count > limit { entries[recency.removeFirst()] = nil }
    }
    /// Reads the newest page of a conversation the user is likely to open next.
    func prefetch(_ session: Session, freshness: TimeInterval = 20) async {
        let key = session.key
        let skip: Bool = locked {
            if pending.contains(key) { return true }
            if let e = entries[key], Date().timeIntervalSince(e.stamp) < freshness { return true }
            pending.insert(key); return false
        }
        guard !skip else { return }
        defer { locked { _ = pending.remove(key) } }
        if let h: History = try? await Worker.call(["--host", session.host, "history", session.agent, session.id]) {
            store(key, history: h)
        }
    }
}

@main struct HarnessDeskApp: App {
    init() {
        NSApplication.shared.setActivationPolicy(.regular)
        if !SnapshotTour.requested { AppAppearance.apply() }
        HangWatchdog.shared.start()
        SnapshotTour.startIfRequested()
        if !SnapshotTour.requested {
            DispatchQueue.global(qos: .utility).async { PhoneHost.sync() }
            let hosts = UserDefaults.standard.stringArray(forKey: "hosts") ?? []
            Task.detached(priority: .utility) { await PhoneHost.syncRemotes(hosts) }
        }
        let args = CommandLine.arguments
        if let index = args.firstIndex(of: "--import-phone-pairing"), index + 1 < args.count {
            do { try MacPairing.save(String(contentsOfFile: args[index + 1], encoding: .utf8)) }
            catch { NSLog("无法导入手机配对文件：%@", error.localizedDescription) }
        }
    }
    var body: some Scene {
        WindowGroup("OneCode") { WorkspaceView().tint(Theme.ink) }
            .windowStyle(.hiddenTitleBar)
            .windowToolbarStyle(.unified(showsTitle: false))
            .defaultSize(width: 1180, height: 740)
            .commands { OneCodeCommands() }
        Settings { OneCodeSettings() }
    }
}
