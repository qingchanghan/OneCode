import AppKit
import Foundation

/// Live token-by-token streaming update pushed over `live.py --daemon` (DSH /api/remote.mux WebSocket).
struct LiveDelta: Sendable, Equatable {
    let text: String
    let reasoning: String
    let active: Bool
}

/// Persistent, multiplexed NDJSON connection to a single host daemon (`host.mjs --daemon` or `live.py --daemon`),
/// locally or over a single long-lived SSH pipe. Eliminates per-request Python/Node/SSH fork overhead,
/// supports real-time push events (`history`), reconnects transparently on drop, and exits cleanly on EOF.
actor HostChannel {
    enum Kind: String { case query, live }

    let host: String
    let kind: Kind

    private var process: Process?
    private var stdinHandle: FileHandle?
    private var nextId = 1
    private var pending = [Int: CheckedContinuation<Data, Error>]()
    private var readyWaiters = [CheckedContinuation<Void, Error>]()
    private var starting = false
    private var isReady = false
    private var stderrTail = ""
    private var pushHandlers = [String: [UUID: @Sendable (Data) -> Void]]() // "agent/id" -> token -> callback
    private var activeSubs = [String: (agent: String, id: String, limit: Int)]()
    private var deltaHandlers = [String: [UUID: @Sendable (LiveDelta) -> Void]]()
    private var activeDeltaSubs = [String: (agent: String, id: String)]()
    private let readQueue: DispatchQueue

    init(host: String, kind: Kind) {
        self.host = host
        self.kind = kind
        self.readQueue = DispatchQueue(label: "dev.harnessdesk.channel.\(kind.rawValue).\(host)", qos: .userInitiated)
    }

    // MARK: - Public RPC & Push API

    func call(_ req: [String: Any], timeout: Double = 45) async throws -> Data {
        try await ensureConnected()
        let rid = nextId
        nextId += 1
        let envelope: [String: Any] = ["id": rid, "req": req]
        let payload = try JSONSerialization.data(withJSONObject: envelope)
        guard let writer = stdinHandle else { throw ClientError.message("连接尚未就绪") }

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
                pending[rid] = cont
                var line = payload
                line.append(0x0A)
                do {
                    try writer.write(contentsOf: line)
                } catch {
                    pending.removeValue(forKey: rid)
                    cont.resume(throwing: error)
                    teardown(reason: error.localizedDescription)
                    return
                }
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                    await self?.timeoutRequest(rid, seconds: Int(timeout))
                }
            }
        } onCancel: {
            Task { await self.cancelRequest(rid) }
        }
    }

    /// Registers a real-time history push subscription on this `query` channel.
    func addHistoryListener(agent: String, id: String, limit: Int, after: String?,
                            handler: @escaping @Sendable (Data) -> Void) async -> UUID {
        let key = agent + "/" + id
        let token = UUID()
        var map = pushHandlers[key] ?? [:]
        let isFirst = map.isEmpty
        map[token] = handler
        pushHandlers[key] = map
        activeSubs[key] = (agent, id, limit)
        if isFirst {
            var req: [String: Any] = ["op": "subscribe", "agent": agent, "id": id, "limit": limit]
            if let after { req["after"] = after }
            _ = try? await call(req, timeout: 15)
        }
        return token
    }

    func removeHistoryListener(agent: String, id: String, token: UUID) async {
        let key = agent + "/" + id
        guard var map = pushHandlers[key] else { return }
        map.removeValue(forKey: token)
        if map.isEmpty {
            pushHandlers.removeValue(forKey: key)
            activeSubs.removeValue(forKey: key)
            if isReady {
                _ = try? await call(["op": "unsubscribe", "agent": agent, "id": id], timeout: 5)
            }
        } else {
            pushHandlers[key] = map
        }
    }

    /// Registers a live token-by-token delta listener on this `live` channel.
    func addDeltaListener(agent: String, id: String, handler: @escaping @Sendable (LiveDelta) -> Void) async -> UUID {
        let key = agent + "/" + id
        let token = UUID()
        var map = deltaHandlers[key] ?? [:]
        let isFirst = map.isEmpty
        map[token] = handler
        deltaHandlers[key] = map
        activeDeltaSubs[key] = (agent, id)
        if isFirst {
            _ = try? await call(["op": "subscribeStream", "agent": agent, "id": id], timeout: 15)
        }
        return token
    }

    func removeDeltaListener(agent: String, id: String, token: UUID) async {
        let key = agent + "/" + id
        guard var map = deltaHandlers[key] else { return }
        map.removeValue(forKey: token)
        if map.isEmpty {
            deltaHandlers.removeValue(forKey: key)
            activeDeltaSubs.removeValue(forKey: key)
            if isReady {
                _ = try? await call(["op": "unsubscribeStream", "agent": agent, "id": id], timeout: 5)
            }
        } else {
            deltaHandlers[key] = map
        }
    }

    func shutdown() {
        let proc = process
        teardown(reason: "应用正在退出")
        if let proc, proc.isRunning {
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.25) {
                if proc.isRunning { proc.terminate() }
            }
        }
    }

    // MARK: - Connection Lifecycle

    private func ensureConnected() async throws {
        if isReady, let p = process, p.isRunning { return }
        if starting {
            return try await withCheckedThrowingContinuation { cont in
                readyWaiters.append(cont)
            }
        }
        starting = true
        isReady = false
        stderrTail = ""
        do {
            try launchProcess()
        } catch {
            starting = false
            failReadyWaiters(error)
            throw error
        }
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            readyWaiters.append(cont)
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 14_000_000_000)
                await self?.timeoutHandshake()
            }
        }
    }

    private static func resourceURL(_ filename: String) -> URL {
        let packaged = Bundle.main.resourceURL?.appendingPathComponent("Engine").appendingPathComponent(filename)
        if let packaged, FileManager.default.fileExists(atPath: packaged.path) { return packaged }
        return Bundle.module.bundleURL.appendingPathComponent("Resources/\(filename)")
    }

    private static func localNodePath() -> String {
        for path in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
            if FileManager.default.isExecutableFile(atPath: path) { return path }
        }
        return "/usr/bin/env"
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\"'\"'") + "'"
    }

    private func launchProcess() throws {
        let p = Process()
        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        var bootstrapFrame: Data? = nil

        if host == "local" {
            if kind == .query {
                let node = Self.localNodePath()
                let script = Self.resourceURL("host.mjs").path
                p.executableURL = URL(fileURLWithPath: node)
                p.arguments = node == "/usr/bin/env" ? ["node", "--no-warnings", script, "--daemon"] : ["--no-warnings", script, "--daemon"]
            } else {
                p.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
                p.arguments = ["-u", Self.resourceURL("live.py").path, "--daemon"]
            }
        } else {
            guard host.range(of: "^[A-Za-z0-9][A-Za-z0-9_@.-]*$", options: .regularExpression) != nil else {
                throw ClientError.message("请输入 SSH 配置中的主机别名")
            }
            let sshArgs = [
                "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
                "--", host
            ]
            p.executableURL = URL(fileURLWithPath: "/usr/bin/ssh")
            if kind == .query {
                let src = try Data(contentsOf: Self.resourceURL("host.mjs"))
                let loader = """
                const fs=require('node:fs'),os=require('node:os'),p=require('node:path'),u=require('node:url');\
                let buf=Buffer.alloc(0);\
                process.stdin.on('data',function onData(c){\
                buf=Buffer.concat([buf,c]);\
                const nl=buf.indexOf(10);if(nl<0)return;\
                const len=parseInt(buf.subarray(0,nl).toString(),10);\
                if(buf.length<nl+1+len)return;\
                process.stdin.removeListener('data',onData);process.stdin.pause();\
                const src=buf.subarray(nl+1,nl+1+len),rest=buf.subarray(nl+1+len);\
                const f=p.join(os.tmpdir(),'onecode-host-'+process.pid+'.mjs');\
                fs.writeFileSync(f,src,{mode:0o600});process.env.ONECODE_DAEMON='1';\
                if(rest.length)process.stdin.unshift(rest);\
                import(u.pathToFileURL(f).href).finally(()=>{try{fs.unlinkSync(f)}catch{}});\
                });
                """
                p.arguments = sshArgs + ["node --no-warnings -e " + Self.shellQuote(loader)]
                var frame = Data("\(src.count)\n".utf8)
                frame.append(src)
                bootstrapFrame = frame
            } else {
                let src = try Data(contentsOf: Self.resourceURL("live.py"))
                let loader = "import os,sys; os.environ['ONECODE_DAEMON']='1'; r=sys.stdin.buffer; code=r.read(int(r.readline())); exec(compile(code,'live.py','exec'),{'__name__':'__main__'})"
                let remote = "p=$(command -v python3.9 || command -v python3) && exec \"$p\" -u -c " + Self.shellQuote(loader)
                p.arguments = sshArgs + [remote]
                var frame = Data("\(src.count)\n".utf8)
                frame.append(src)
                bootstrapFrame = frame
            }
        }

        p.standardInput = stdinPipe
        p.standardOutput = stdoutPipe
        p.standardError = stderrPipe
        try p.run()

        self.process = p
        self.stdinHandle = stdinPipe.fileHandleForWriting

        if let frame = bootstrapFrame {
            try stdinPipe.fileHandleForWriting.write(contentsOf: frame)
        }

        // Capture stderr tail for actionable error messages if the SSH / daemon exits.
        stderrPipe.fileHandleForReading.readabilityHandler = { [weak self] fh in
            let chunk = fh.availableData
            if chunk.isEmpty { fh.readabilityHandler = nil; return }
            let text = String(decoding: chunk, as: UTF8.self)
            Task { await self?.appendStderr(text) }
        }

        let outFH = stdoutPipe.fileHandleForReading
        let expectedProc = p
        readQueue.async { [weak self] in
            var buffer = Data()
            while true {
                let chunk = outFH.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let nl = buffer.firstIndex(of: 0x0A) {
                    let lineData = Data(buffer[..<nl])
                    buffer.removeSubrange(...nl)
                    if !lineData.isEmpty {
                        Task { await self?.handleLine(lineData, from: expectedProc) }
                    }
                }
            }
            Task { await self?.handleEOF(from: expectedProc) }
        }
    }

    private func appendStderr(_ text: String) {
        stderrTail = String((stderrTail + text).suffix(900))
    }

    private func handleLine(_ lineData: Data, from proc: Process) {
        guard process === proc else { return }
        guard let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] else { return }

        if obj["ready"] as? Bool == true {
            isReady = true
            starting = false
            let waiters = readyWaiters
            readyWaiters.removeAll()
            for w in waiters { w.resume() }
            // Re-subscribe any active real-time streams after a reconnect.
            if !activeSubs.isEmpty {
                let subs = activeSubs
                Task {
                    for (_, sub) in subs {
                        _ = try? await self.call(["op": "subscribe", "agent": sub.agent, "id": sub.id, "limit": sub.limit], timeout: 15)
                    }
                }
            }
            if !activeDeltaSubs.isEmpty {
                let dsubs = activeDeltaSubs
                Task {
                    for (_, sub) in dsubs {
                        _ = try? await self.call(["op": "subscribeStream", "agent": sub.agent, "id": sub.id], timeout: 15)
                    }
                }
            }
            return
        }

        if let event = obj["event"] as? String, event == "history",
           let agent = obj["agent"] as? String, let id = obj["id"] as? String,
           let payloadObj = obj["data"],
           let payloadData = try? JSONSerialization.data(withJSONObject: payloadObj) {
            let key = agent + "/" + id
            if let handlers = pushHandlers[key] {
                for cb in handlers.values { cb(payloadData) }
            }
            return
        }

        if let event = obj["event"] as? String, event == "delta",
           let agent = obj["agent"] as? String, let id = obj["id"] as? String {
            let delta = LiveDelta(
                text: (obj["text"] as? String) ?? "",
                reasoning: (obj["reasoning"] as? String) ?? "",
                active: (obj["active"] as? Bool) ?? false
            )
            let key = agent + "/" + id
            if let handlers = deltaHandlers[key] {
                for cb in handlers.values { cb(delta) }
            }
            return
        }

        if let rid = obj["id"] as? Int, let cont = pending.removeValue(forKey: rid) {
            if obj["ok"] as? Bool == true, let val = obj["value"],
               let valData = try? JSONSerialization.data(withJSONObject: val) {
                cont.resume(returning: valData)
            } else {
                let msg = (obj["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                cont.resume(throwing: ClientError.message(msg?.isEmpty == false ? msg! : "主机请求失败"))
            }
        }
    }

    private func handleEOF(from proc: Process) {
        guard process === proc else { return }
        let tail = stderrTail.trimmingCharacters(in: .whitespacesAndNewlines)
        let reason = tail.isEmpty ? "与 \(host == "local" ? "本机服务" : host) 的长连接已断开，下次操作将自动重连" : String(tail.suffix(400))
        teardown(reason: reason)
    }

    private func timeoutHandshake() {
        guard starting && !isReady else { return }
        let tail = stderrTail.trimmingCharacters(in: .whitespacesAndNewlines)
        let msg = tail.isEmpty ? "连接 \(host == "local" ? "本机服务" : host) 超时（14 秒），请检查 SSH 连接" : String(tail.suffix(400))
        teardown(reason: msg)
    }

    private func timeoutRequest(_ rid: Int, seconds: Int) {
        if let cont = pending.removeValue(forKey: rid) {
            cont.resume(throwing: ClientError.message("请求超时（\(seconds) 秒），请检查 \(host == "local" ? "本机" : host) 连接后重试"))
        }
    }

    private func cancelRequest(_ rid: Int) {
        if let cont = pending.removeValue(forKey: rid) {
            cont.resume(throwing: CancellationError())
        }
    }

    private func failReadyWaiters(_ error: Error) {
        let waiters = readyWaiters
        readyWaiters.removeAll()
        for w in waiters { w.resume(throwing: error) }
    }

    private func teardown(reason: String) {
        isReady = false
        starting = false
        if let fh = stdinHandle {
            try? fh.close()
            stdinHandle = nil
        }
        let proc = process
        process = nil
        if let proc, proc.isRunning { proc.terminate() }
        let err = ClientError.message(reason)
        failReadyWaiters(err)
        let inflight = pending
        pending.removeAll()
        for (_, cont) in inflight { cont.resume(throwing: err) }
    }
}

/// Manages persistent query & live connections per host, routes `Worker.call` transparently,
/// and exposes real-time `subscribeHistory` streams + batched `RunWatcher` status updates.
final class HostConnectionPool: @unchecked Sendable {
    static let shared = HostConnectionPool()

    private let lock = NSLock()
    private var queryMap = [String: HostChannel]()
    private var liveMap = [String: HostChannel]()

    private init() {
        NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { _ in
            HostConnectionPool.shared.shutdownAll()
        }
    }

    func queryChannel(for host: String) -> HostChannel {
        lock.lock(); defer { lock.unlock() }
        if let existing = queryMap[host] { return existing }
        let ch = HostChannel(host: host, kind: .query)
        queryMap[host] = ch
        return ch
    }

    func liveChannel(for host: String) -> HostChannel {
        lock.lock(); defer { lock.unlock() }
        if let existing = liveMap[host] { return existing }
        let ch = HostChannel(host: host, kind: .live)
        liveMap[host] = ch
        return ch
    }

    func shutdownAll() {
        lock.lock()
        let channels = Array(queryMap.values) + Array(liveMap.values)
        queryMap.removeAll()
        liveMap.removeAll()
        lock.unlock()
        for ch in channels {
            Task { await ch.shutdown() }
        }
    }

    /// Real-time push stream of `History` updates whenever the session file changes on `host`.
    func subscribeHistory(host: String, agent: String, id: String, limit: Int = 300, after: String? = nil) -> AsyncStream<History> {
        let ch = queryChannel(for: host)
        return AsyncStream { continuation in
            let tokenBox = TokenBox()
            let subTask = Task {
                let token = await ch.addHistoryListener(agent: agent, id: id, limit: limit, after: after) { data in
                    if let h = try? JSONDecoder().decode(History.self, from: data) {
                        continuation.yield(h)
                    }
                }
                tokenBox.set(token)
            }
            continuation.onTermination = { _ in
                subTask.cancel()
                Task {
                    if let tok = tokenBox.get() {
                        await ch.removeHistoryListener(agent: agent, id: id, token: tok)
                    }
                }
            }
        }
    }

    /// Real-time token-by-token stream from native agent WebSocket (`live.py --daemon`).
    func subscribeStream(host: String, agent: String, id: String) -> AsyncStream<LiveDelta> {
        let ch = liveChannel(for: host)
        return AsyncStream { continuation in
            let tokenBox = TokenBox()
            let subTask = Task {
                let token = await ch.addDeltaListener(agent: agent, id: id) { delta in
                    continuation.yield(delta)
                }
                tokenBox.set(token)
            }
            continuation.onTermination = { _ in
                subTask.cancel()
                Task {
                    if let tok = tokenBox.get() {
                        await ch.removeDeltaListener(agent: agent, id: id, token: tok)
                    }
                }
            }
        }
    }

    private final class TokenBox: @unchecked Sendable {
        private let lock = NSLock()
        private var token: UUID?
        func set(_ t: UUID) { lock.lock(); token = t; lock.unlock() }
        func get() -> UUID? { lock.lock(); defer { lock.unlock() }; return token }
    }

    /// Fast single-round-trip status check for multiple sessions on one host (used by RunWatcher).
    func batchStatus(host: String, sessions: [(agent: String, id: String)]) async -> [String: Bool]? {
        guard !sessions.isEmpty else { return [:] }
        struct Row: Decodable { let agent, id: String; let running: Bool }
        struct Reply: Decodable { let statuses: [Row] }
        let req: [String: Any] = [
            "op": "batchStatus",
            "sessions": sessions.map { ["agent": $0.agent, "id": $0.id] }
        ]
        guard let data = try? await liveChannel(for: host).call(req, timeout: 15),
              let reply = try? JSONDecoder().decode(Reply.self, from: data) else { return nil }
        var out = [String: Bool]()
        for row in reply.statuses {
            out[[host, row.agent, row.id].joined(separator: "\u{1f}")] = row.running
        }
        return out
    }

    // MARK: - Transparent `Worker.call` Router

    /// Routes standard `hdesk.py` CLI invocations directly over persistent host daemons.
    /// Returns `nil` for rare CLI-only ops (`sync-phone-host`, `priceLookup`) so they fall back to `hdesk.py`.
    func call(args: [String], input: String) async throws -> Data? {
        var hosts = [String]()
        var pos = [String]()
        var flags = [String: String]()
        var boolFlags = Set<String>()
        var i = 0
        while i < args.count {
            let a = args[i]
            if a == "--host", i + 1 < args.count {
                let h = args[i + 1]
                if !hosts.contains(h) { hosts.append(h) }
                i += 2
            } else if a == "--structured" {
                boolFlags.insert(a); i += 1
            } else if a.hasPrefix("--"), i + 1 < args.count {
                flags[a] = args[i + 1]; i += 2
            } else {
                pos.append(a); i += 1
            }
        }
        if hosts.isEmpty { hosts = ["local"] }
        guard let op = pos.first else { return nil }

        switch op {
        case "list":
            return try await callList(hosts: hosts)

        case "search-all":
            guard pos.count >= 2 else { return nil }
            return try await callSearchAll(hosts: hosts, query: pos[1])

        case "history":
            guard hosts.count == 1, pos.count >= 3 else { return nil }
            var req: [String: Any] = ["op": "history", "agent": pos[1], "id": pos[2]]
            if let b = flags["--before"].flatMap(Int.init) { req["before"] = b }
            if let a = flags["--after"] { req["after"] = a }
            if let l = flags["--limit"].flatMap(Int.init) { req["limit"] = l }
            return try await queryChannel(for: hosts[0]).call(req, timeout: 45)

        case "search":
            guard hosts.count == 1, pos.count >= 4 else { return nil }
            let req: [String: Any] = ["op": "search", "agent": pos[1], "id": pos[2], "query": pos[3]]
            return try await queryChannel(for: hosts[0]).call(req, timeout: 30)

        case "image":
            guard hosts.count == 1, pos.count >= 5, let idx = Int(pos[3]), let part = Int(pos[4]) else { return nil }
            let req: [String: Any] = ["op": "image", "agent": pos[1], "id": pos[2], "index": idx, "part": part]
            return try await queryChannel(for: hosts[0]).call(req, timeout: 30)

        case "changes":
            guard hosts.count == 1, pos.count >= 3 else { return nil }
            var req: [String: Any] = ["op": "changes", "path": pos[1], "scope": pos[2]]
            if let b = flags["--base"] { req["base"] = b }
            if let f = flags["--file"] { req["file"] = f }
            if let c = flags["--context"].flatMap(Int.init) { req["context"] = c }
            return try await queryChannel(for: hosts[0]).call(req, timeout: 30)

        case "read-file":
            guard hosts.count == 1, pos.count >= 2 else { return nil }
            var req: [String: Any] = ["op": "readFile", "path": pos[1]]
            if let r = flags["--root"] { req["root"] = r }
            return try await queryChannel(for: hosts[0]).call(req, timeout: 25)

        case "folders":
            guard hosts.count == 1 else { return nil }
            var req: [String: Any] = ["op": "folders"]
            if pos.count >= 2 { req["path"] = pos[1] }
            return try await queryChannel(for: hosts[0]).call(req, timeout: 20)

        case "priceRead", "priceSave":
            guard hosts.count == 1, pos.count >= 3 else { return nil }
            var req: [String: Any] = ["op": op, "provider": pos[1], "model": pos[2]]
            if op == "priceSave", let obj = try? JSONSerialization.jsonObject(with: Data(input.utf8)) {
                req["price"] = obj
            }
            return try await queryChannel(for: hosts[0]).call(req, timeout: 20)

        case "create":
            guard hosts.count == 1, pos.count >= 3 else { return nil }
            let host = hosts[0]
            let req: [String: Any] = [
                "op": "create", "agent": pos[1], "project": pos[2],
                "text": input, "localDesktop": host == "local"
            ]
            return try await liveChannel(for: host).call(req, timeout: 200)

        case "status", "send", "steer", "queue", "attachment", "info", "interrupt", "rename":
            guard hosts.count == 1, pos.count >= 3 else { return nil }
            let host = hosts[0], agent = pos[1], id = pos[2]
            if host == "local" && agent == "Codex" && ["send", "steer", "queue", "interrupt", "rename"].contains(op) {
                throw ClientError.message("本机 Codex Desktop 会话仅供阅读，请在原生窗口发送或引导")
            }
            if op == "info" && ["Claude Code", "Antigravity"].contains(agent) {
                return try await queryChannel(for: host).call(["op": "quota", "agent": agent], timeout: 20)
            }
            var req: [String: Any] = ["op": op, "agent": agent, "id": id, "text": input]
            if boolFlags.contains("--structured"),
               let payload = try? JSONSerialization.jsonObject(with: Data(input.utf8)) as? [String: Any] {
                for key in ["text", "images", "options"] where payload[key] != nil {
                    req[key] = payload[key]
                }
            }
            if op == "info" { req["localDesktop"] = (host == "local") }
            if op == "rename" { req["title"] = input }
            if op == "attachment", pos.count >= 4 { req["attachmentId"] = pos[3] }
            if let turnId = flags["--turn-id"] { req["expectedTurnId"] = turnId }
            return try await liveChannel(for: host).call(req, timeout: 45)

        default:
            return nil
        }
    }

    private func callList(hosts: [String]) async throws -> Data {
        typealias HostOut = (host: String, sessions: [[String: Any]], warnings: [String], ok: Bool)
        let results: [HostOut] = await withTaskGroup(of: HostOut.self) { group in
            for h in hosts {
                group.addTask {
                    do {
                        let data = try await self.queryChannel(for: h).call(["op": "list"], timeout: 30)
                        let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
                        let rawSessions = (obj["sessions"] as? [[String: Any]]) ?? []
                        let tagged = rawSessions.map { row -> [String: Any] in
                            var copy = row; copy["host"] = h; return copy
                        }
                        let warns = ((obj["warnings"] as? [String]) ?? []).map { "\(h) · \($0)" }
                        return (h, tagged, warns, true)
                    } catch {
                        return (h, [], ["\(h) · \(error.localizedDescription)"], false)
                    }
                }
            }
            var all = [HostOut]()
            for await r in group { all.append(r) }
            return all
        }
        var sessions = [[String: Any]]()
        var warnings = [String]()
        var online = [String]()
        for h in hosts {
            if let r = results.first(where: { $0.host == h }) {
                sessions.append(contentsOf: r.sessions)
                warnings.append(contentsOf: r.warnings)
                if r.ok { online.append(h) }
            }
        }
        if online.isEmpty {
            throw ClientError.message(warnings.joined(separator: "\n"))
        }
        sessions.sort { (($0["updated"] as? Double) ?? 0) > (($1["updated"] as? Double) ?? 0) }
        return try JSONSerialization.data(withJSONObject: ["sessions": sessions, "warnings": warnings, "online": online])
    }

    private func callSearchAll(hosts: [String], query: String) async throws -> Data {
        typealias SearchOut = (hits: [[String: Any]], scanned: Int)
        let results: [SearchOut] = await withTaskGroup(of: SearchOut.self) { group in
            for h in hosts {
                group.addTask {
                    do {
                        let data = try await self.queryChannel(for: h).call(["op": "searchAll", "query": query], timeout: 25)
                        let obj = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
                        let rawHits = (obj["hits"] as? [[String: Any]]) ?? []
                        let tagged = rawHits.map { row -> [String: Any] in
                            var copy = row; copy["host"] = h; return copy
                        }
                        return (tagged, (obj["scanned"] as? Int) ?? 0)
                    } catch {
                        return ([], 0)
                    }
                }
            }
            var all = [SearchOut]()
            for await r in group { all.append(r) }
            return all
        }
        var hits = results.flatMap(\.hits)
        let scanned = results.reduce(0) { $0 + $1.scanned }
        hits.sort { (($0["updated"] as? Double) ?? 0) > (($1["updated"] as? Double) ?? 0) }
        return try JSONSerialization.data(withJSONObject: ["hits": Array(hits.prefix(60)), "scanned": scanned])
    }
}
