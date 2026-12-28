import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import UserNotifications
@preconcurrency import WebKit

/// Serves the offline bundled React/TS static files (`index.html`, `mobile.js`, `mobile.css`)
/// from `Bundle.main` over a clean `onecode://app/` custom scheme (0 ms load, zero CORS friction).
private final class OneCodeBundleSchemeHandler: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let reqPath = urlSchemeTask.request.url?.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")) ?? ""
        let filename = reqPath.isEmpty ? "index.html" : (reqPath as NSString).lastPathComponent
        let name = (filename as NSString).deletingPathExtension
        let ext = (filename as NSString).pathExtension

        let url = Bundle.main.url(forResource: name, withExtension: ext, subdirectory: "WebApp")
            ?? Bundle.main.url(forResource: name, withExtension: ext)
        guard let fileURL = url, let data = try? Data(contentsOf: fileURL) else {
            urlSchemeTask.didFailWithError(NSError(domain: NSURLErrorDomain, code: NSURLErrorFileDoesNotExist))
            return
        }
        let mime: String
        switch ext.lowercased() {
        case "html": mime = "text/html; charset=utf-8"
        case "js", "mjs": mime = "application/javascript; charset=utf-8"
        case "css": mime = "text/css; charset=utf-8"
        case "svg": mime = "image/svg+xml"
        case "png": mime = "image/png"
        default: mime = "application/octet-stream"
        }
        let resp = HTTPURLResponse(
            url: urlSchemeTask.request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": mime, "Cache-Control": "no-cache"]
        )!
        urlSchemeTask.didReceive(resp)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}

/// Bridges the shared React/TS `window.onecode` API directly to the native iOS E2EE `PhoneRelay`,
/// `PairingKeychain`, `PHPickerViewController`, `UIImpactFeedbackGenerator`, and persistent local store.
@MainActor
final class MobileWebBridge: NSObject, ObservableObject, WKScriptMessageHandler, PHPickerViewControllerDelegate, UIDocumentPickerDelegate, UNUserNotificationCenterDelegate {
    weak var webView: WKWebView?
    let model: WorkspaceModel
    var onOpenPairing: () -> Void = {}

    private var machineIdByName: [String: String] = [:]
    private var machineNameById: [String: String] = [:]
    private var visibleSessionKey: String?
    private var subHost: String?
    private var subAgent: String?
    private var subId: String?
    private var subAfter: String?
    private var pollTask: Task<Void, Never>?
    private var runningKeys: Set<String> = []
    private var pendingQuestionKeys: Set<String> = []
    private var notifiedQuestionIds: Set<String> = []
    private var teamWorkerKeys: Set<String> = []
    private var teamSilentQuestionWorkerKeys: Set<String> = []
    private var seededInitialQuestions = false
    private var sessionMetaByKey: [String: (title: String, host: String, agent: String, id: String)] = [:]
    private var imagePickerContinuation: CheckedContinuation<[[String: String]], Never>?
    private var filePickerContinuation: CheckedContinuation<[String: Any], Never>?

    private static let settingsKey = "onecode.mobile.settings.v1"
    private static let draftsKey = "onecode.mobile.drafts.v1"
    private static let cachedKey = "onecode.mobile.sessions.v1"

    init(model: WorkspaceModel) {
        self.model = model
        super.init()
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let key = response.notification.request.content.userInfo["sessionKey"] as? String
        if let key, !key.isEmpty {
            await MainActor.run {
                self.emit(event: "ui:open-session", payload: key)
            }
        }
    }

    func handleDeepLink(_ url: URL) {
        guard url.scheme == "onecode",
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return }
        let items = comps.queryItems ?? []
        let host = items.first(where: { $0.name == "host" })?.value ?? ""
        let agent = items.first(where: { $0.name == "agent" })?.value ?? ""
        let sid = items.first(where: { $0.name == "id" })?.value ?? ""
        if !host.isEmpty && !agent.isEmpty && !sid.isEmpty {
            emit(event: "ui:open-session", payload: "\(host)\u{1F}\(agent)\u{1F}\(sid)")
        } else if !sid.isEmpty {
            emit(event: "ui:open-session", payload: sid)
        }
    }

    private func postLocalNotification(title: String, subtitle: String, body: String, sessionKey: String) {
        let cfg = loadSettings()
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        if (cfg["notifySound"] as? Bool) ?? true {
            content.sound = .default
        }
        content.userInfo = ["sessionKey": sessionKey]
        let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

    private func updateAppBadge() {
        let cfg = loadSettings()
        let unread = (cfg["unread"] as? [String])?.count ?? 0
        let count = max(pendingQuestionKeys.count, unread)
        UNUserNotificationCenter.current().setBadgeCount(count, withCompletionHandler: nil)
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    func notifyTheme(dark: Bool) {
        emit(event: "ui:theme-updated", payload: dark)
    }

    func reloadSessions() {
        emit(event: "ui:command", payload: "refresh")
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? Int,
              let method = body["method"] as? String else { return }
        let args = body["args"] as? [Any] ?? []
        Task { @MainActor in
            do {
                let result = try await self.dispatch(method: method, args: args)
                self.resolve(id: id, value: result)
            } catch {
                self.reject(id: id, message: error.localizedDescription)
            }
        }
    }

    // MARK: - Local persisted settings / drafts / unread

    private func loadSettings() -> [String: Any] {
        if let data = UserDefaults.standard.data(forKey: Self.settingsKey),
           var obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            if !(obj["archived"] is [Any]) { obj["archived"] = [] }
            if !(obj["unarchived"] is [Any]) { obj["unarchived"] = [] }
            return obj
        }
        return [
            "hosts": [],
            "appearance": "system",
            "readingSize": 14.5,
            "wideReading": false,
            "notifyReplies": true,
            "notifyQuestions": true,
            "notifyPreview": true,
            "notifySound": true,
            "notifyWebhooks": [],
            "dockBadge": false,
            "pins": [],
            "hidden": [],
            "unread": [],
            "archived": [],
            "unarchived": [],
            "sidebarMode": "recent",
            "browseOrder": "机器|项目",
            "newDraft": ["host": "", "agent": "DeepSeek Harness", "project": "", "message": ""]
        ]
    }

    private func saveSettings(_ dict: [String: Any]) {
        if let data = try? JSONSerialization.data(withJSONObject: dict) {
            UserDefaults.standard.set(data, forKey: Self.settingsKey)
        }
    }

    private func loadDrafts() -> [String: String] {
        UserDefaults.standard.dictionary(forKey: Self.draftsKey) as? [String: String] ?? [:]
    }

    private func saveDraft(key: String, text: String) {
        var cur = loadDrafts()
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            cur.removeValue(forKey: key)
        } else {
            cur[key] = text
        }
        UserDefaults.standard.set(cur, forKey: Self.draftsKey)
    }

    private func loadCachedSessions() -> [[String: Any]] {
        if let data = UserDefaults.standard.data(forKey: Self.cachedKey),
           let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] {
            return arr
        }
        return []
    }

    private func saveCachedSessions(_ sessions: [[String: Any]]) {
        if let data = try? JSONSerialization.data(withJSONObject: Array(sessions.prefix(400))) {
            UserDefaults.standard.set(data, forKey: Self.cachedKey)
        }
    }

    // MARK: - Relay helper

    private func relayForHost(_ hostLabel: String) throws -> PhoneRelay {
        guard let base = model.relay else { throw RelayError("尚未配对开发机，请点击左下角手机图标配对") }
        let targetId = machineIdByName[hostLabel]
            ?? (machineNameById[hostLabel] != nil ? hostLabel : nil)
            ?? model.machines.first(where: { $0.name == hostLabel || $0.id == hostLabel })?.id
            ?? base.target
        return base.routed(targetId)
    }

    // MARK: - Method Router

    private func dispatch(method: String, args: [Any]) async throws -> Any {
        switch method {
        case "state:bootstrap":
            let isDark = UITraitCollection.current.userInterfaceStyle == .dark
            var settings = loadSettings()
            if let names = model.machines.isEmpty ? nil : model.machines.map(\.name) {
                settings["hosts"] = names
            }
            return [
                "settings": settings,
                "drafts": loadDrafts(),
                "cachedSessions": loadCachedSessions(),
                "running": Array(runningKeys),
                "pendingQuestionKeys": Array(pendingQuestionKeys),
                "systemDark": isDark
            ]

        case "notify:test":
            postLocalNotification(
                title: "OneCode 通知测试",
                subtitle: "新回复与 Agent 提问提醒已就绪",
                body: "收到新回复或 Agent 提问时，将第一时间在 iPhone 上弹出提醒。",
                sessionKey: ""
            )
            return ["localShown": true, "webhooks": []]

        case "settings:update":
            let patch = args.first as? [String: Any] ?? [:]
            var cur = loadSettings()
            for (k, v) in patch { cur[k] = v }
            saveSettings(cur)
            updateAppBadge()
            return cur

        case "drafts:set":
            if let key = args.first as? String, let text = args.dropFirst().first as? String {
                saveDraft(key: key, text: text)
            }
            return true

        case "host:list":
            guard let base = model.relay else {
                return ["sessions": [], "warnings": ["尚未配对开发机"], "online": []]
            }
            let routes = try await base.machines()
            var newIdByName: [String: String] = [:]
            var newNameById: [String: String] = [:]
            for r in routes {
                newIdByName[r.name] = r.id
                newNameById[r.id] = r.name
            }
            machineIdByName = newIdByName
            machineNameById = newNameById
            let onlineRoutes = routes.filter(\.online)
            var allSessions: [[String: Any]] = []
            var warnings: [String] = []
            var onlineNames: [String] = []
            var nextRunning: Set<String> = []

            await withTaskGroup(of: (String, [[String: Any]], String?, [String]).self) { group in
                for route in onlineRoutes {
                    group.addTask {
                        do {
                            let raw = try await base.routed(route.id).callRaw(["op": "list"])
                            guard let dict = raw as? [String: Any],
                                  let list = dict["sessions"] as? [[String: Any]] else {
                                return (route.name, [], nil, [])
                            }
                            let hostName = (dict["host"] as? String) ?? route.name
                            var mapped: [[String: Any]] = []
                            var runList: [String] = []
                            for var s in list {
                                s["host"] = hostName
                                if (s["running"] as? Bool) == true,
                                   let ag = s["agent"] as? String, let sid = s["id"] as? String {
                                    runList.append("\(hostName)\u{1F}\(ag)\u{1F}\(sid)")
                                }
                                mapped.append(s)
                            }
                            return (hostName, mapped, nil, runList)
                        } catch {
                            return (route.name, [], "\(route.name) · \(error.localizedDescription)", [])
                        }
                    }
                }
                for await (hName, list, warn, runs) in group {
                    if let w = warn {
                        warnings.append(w)
                    } else {
                        onlineNames.append(hName)
                        allSessions.append(contentsOf: list)
                        nextRunning.formUnion(runs)
                    }
                }
            }
            // Also persist latest host list so Sidebar shows exact online counts
            var s = loadSettings()
            let allHostNames = routes.map(\.name)
            if !allHostNames.isEmpty {
                s["hosts"] = allHostNames
                saveSettings(s)
            }
            // Detect sessions that finished or received a new pending question since last poll
            var nextPQKeys: Set<String> = []
            let cfg = loadSettings()
            let notifyReplies = (cfg["notifyReplies"] as? Bool) ?? true
            let notifyQuestions = (cfg["notifyQuestions"] as? Bool) ?? true
            let notifyPreview = (cfg["notifyPreview"] as? Bool) ?? true
            for s in allSessions {
                guard let h = s["host"] as? String, let ag = s["agent"] as? String, let sid = s["id"] as? String else { continue }
                let k = "\(h)\u{1F}\(ag)\u{1F}\(sid)"
                let title = (s["title"] as? String) ?? sid
                sessionMetaByKey[k] = (title: title, host: h, agent: ag, id: sid)
                if let pq = s["pendingQuestion"] as? [String: Any],
                   let callId = pq["callId"] as? String, !callId.isEmpty {
                    nextPQKeys.insert(k)
                    let dedupe = "\(k):\(callId)"
                    if !notifiedQuestionIds.contains(dedupe) {
                        notifiedQuestionIds.insert(dedupe)
                        if seededInitialQuestions && notifyQuestions && k != visibleSessionKey && !teamSilentQuestionWorkerKeys.contains(k) {
                            let qText = (pq["question"] as? String) ?? "Agent 正在等待你的回答"
                            postLocalNotification(
                                title: "❓ \(title)",
                                subtitle: "\(ag) · \(h) 等待你的回答",
                                body: notifyPreview ? String(qText.prefix(140)) : "收到一条新的 Agent 提问，点击回答",
                                sessionKey: k
                            )
                        }
                    }
                }
            }
            seededInitialQuestions = true
            if nextPQKeys != pendingQuestionKeys {
                pendingQuestionKeys = nextPQKeys
                emit(event: "stream:questions", payload: Array(pendingQuestionKeys))
            }
            for prev in runningKeys where !nextRunning.contains(prev) && prev != visibleSessionKey {
                if teamWorkerKeys.contains(prev) { continue }
                emit(event: "stream:finished", payload: prev)
                if notifyReplies, let meta = sessionMetaByKey[prev] {
                    postLocalNotification(
                        title: meta.title,
                        subtitle: "\(meta.agent) · \(meta.host) 回复完成",
                        body: "新回复已就绪，点击查看",
                        sessionKey: prev
                    )
                }
            }
            runningKeys = nextRunning
            updateAppBadge()
            emit(event: "stream:running", payload: Array(runningKeys))

            allSessions.sort { (($0["updated"] as? Double) ?? 0) > (($1["updated"] as? Double) ?? 0) }
            saveCachedSessions(allSessions)
            if let autoOpen = ProcessInfo.processInfo.environment["ONECODE_SIM_OPEN"], !autoOpen.isEmpty {
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    self?.emit(event: "ui:open-session", payload: autoOpen)
                }
            }
            return ["sessions": allSessions, "warnings": warnings, "online": onlineNames]

        case "host:searchAll":
            guard let base = model.relay else { return ["hits": [], "scanned": 0] }
            let query = (args.dropFirst().first as? String) ?? ""
            guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return ["hits": [], "scanned": 0]
            }
            let routes = (try? await base.machines().filter(\.online)) ?? []
            var hits: [[String: Any]] = []
            var scanned = 0
            for route in routes {
                if let raw = try? await base.routed(route.id).callRaw(["op": "searchAll", "query": query]) as? [String: Any] {
                    scanned += (raw["scanned"] as? Int) ?? 0
                    for var h in (raw["hits"] as? [[String: Any]]) ?? [] {
                        h["host"] = route.name
                        hits.append(h)
                    }
                }
            }
            hits.sort { (($0["updated"] as? Double) ?? 0) > (($1["updated"] as? Double) ?? 0) }
            return ["hits": Array(hits.prefix(60)), "scanned": scanned]

        case "host:history":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = ["op": "history", "agent": p["agent"] ?? "", "id": p["id"] ?? ""]
            if let before = p["before"] as? Int { cmd["before"] = before }
            return try await relayForHost(host).callRaw(cmd)

        case "host:image":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            if let nativeId = p["nativeId"] as? String, !nativeId.isEmpty {
                return try await relayForHost(host).callRaw([
                    "op": "attachment", "agent": p["agent"] ?? "", "id": p["id"] ?? "", "attachmentId": nativeId
                ])
            }
            return try await relayForHost(host).callRaw([
                "op": "image", "agent": p["agent"] ?? "", "id": p["id"] ?? "",
                "index": p["index"] ?? 0, "part": p["part"] ?? 0
            ])

        case "host:changes":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = [
                "op": "changes",
                "path": p["path"] ?? "",
                "scope": p["scope"] ?? "working"
            ]
            if let base = p["base"] as? String { cmd["base"] = base }
            if let file = p["file"] as? String { cmd["file"] = file }
            if let ctx = p["context"] as? Int { cmd["context"] = ctx }
            return try await relayForHost(host).callRaw(cmd)

        case "host:readFile":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = ["op": "readFile", "path": p["path"] ?? ""]
            if let root = p["root"] as? String { cmd["root"] = root }
            return try await relayForHost(host).callRaw(cmd)

        case "host:readHtmlFile":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = ["op": "fileBytes", "path": p["path"] ?? ""]
            if let root = p["root"] as? String, !root.isEmpty { cmd["root"] = root }
            do {
                guard let res = try await relayForHost(host).callRaw(cmd) as? [String: Any],
                      let b64 = res["data"] as? String,
                      let data = Data(base64Encoded: b64) else {
                    return ["ok": false, "error": "无法读取 HTML 文件内容"]
                }
                let html = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
                return [
                    "ok": true,
                    "path": (res["path"] as? String) ?? (p["path"] as? String ?? ""),
                    "size": (res["size"] as? Int) ?? data.count,
                    "html": html
                ]
            } catch {
                return ["ok": false, "error": error.localizedDescription]
            }

        case "host:downloadFile":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = ["op": "fileBytes", "path": p["path"] ?? ""]
            if let root = p["root"] as? String { cmd["root"] = root }
            guard let res = try await relayForHost(host).callRaw(cmd) as? [String: Any],
                  let b64 = res["data"] as? String,
                  let data = Data(base64Encoded: b64) else {
                return ["saved": false]
            }
            let name = (res["name"] as? String) ?? "download"
            let tmpURL = FileManager.default.temporaryDirectory.appendingPathComponent(name)
            try data.write(to: tmpURL, options: .atomic)
            if let top = topViewController() {
                let ac = UIActivityViewController(activityItems: [tmpURL], applicationActivities: nil)
                top.present(ac, animated: true)
            }
            return ["saved": true, "savePath": name]

        case "host:folders":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            return try await relayForHost(host).callRaw(["op": "folders", "project": p["path"] ?? "~"])

        case "live:status":
            let p = args.first as? [String: Any] ?? [:]
            let sess = p["session"] as? [String: Any] ?? [:]
            let host = sess["host"] as? String ?? ""
            let agent = sess["agent"] as? String ?? ""
            let sid = sess["id"] as? String ?? ""
            let res = try await relayForHost(host).callRaw(["op": "status", "agent": agent, "id": sid])
            if let dict = res as? [String: Any] {
                let isRun = (dict["running"] as? Bool) == true
                let k = "\(host)\u{1F}\(agent)\u{1F}\(sid)"
                if isRun { runningKeys.insert(k) } else { runningKeys.remove(k) }
                emit(event: "stream:running", payload: Array(runningKeys))
            }
            return res

        case "live:info":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            return try await relayForHost(host).callRaw(["op": "info", "agent": p["agent"] ?? "", "id": p["id"] ?? ""])

        case "live:quotas":
            guard let base = model.relay else {
                return ["fetchedAt": Int(Date().timeIntervalSince1970), "items": []]
            }
            let routes = (try? await base.machines().filter(\.online)) ?? []
            var byAgent: [String: [String: Any]] = [:]
            for route in routes {
                if let raw = try? await base.routed(route.id).callRaw(["op": "quotas"]) as? [String: Any],
                   let items = raw["items"] as? [[String: Any]] {
                    for var item in items {
                        guard let ag = item["agent"] as? String, !ag.isEmpty else { continue }
                        item["host"] = route.name
                        let cw = (item["windows"] as? [[String: Any]])?.count ?? 0
                        let pw = (byAgent[ag]?["windows"] as? [[String: Any]])?.count ?? -1
                        if byAgent[ag] == nil || cw > pw {
                            byAgent[ag] = item
                        }
                    }
                }
            }
            let order = ["Codex", "Antigravity", "Claude Code"]
            let sorted = byAgent.values.sorted {
                let a = order.firstIndex(of: ($0["agent"] as? String) ?? "") ?? 99
                let b = order.firstIndex(of: ($1["agent"] as? String) ?? "") ?? 99
                return a < b
            }
            return ["fetchedAt": Int(Date().timeIntervalSince1970), "items": sorted]

        case "live:send":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = [
                "op": p["op"] ?? "send",
                "agent": p["agent"] ?? "",
                "id": p["id"] ?? "",
                "text": p["text"] ?? "",
                "images": p["images"] ?? []
            ]
            if let files = p["files"] as? [[String: Any]], !files.isEmpty { cmd["files"] = files }
            if let opts = p["options"] as? [String: Any] { cmd["options"] = opts }
            if let turn = p["expectedTurnId"] as? String { cmd["expectedTurnId"] = turn }
            return try await relayForHost(host).callRaw(cmd)

        case "live:interrupt":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = ["op": "interrupt", "agent": p["agent"] ?? "", "id": p["id"] ?? ""]
            if let turn = p["expectedTurnId"] as? String { cmd["expectedTurnId"] = turn }
            return try await relayForHost(host).callRaw(cmd)

        case "live:rename":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            return try await relayForHost(host).callRaw([
                "op": "rename", "agent": p["agent"] ?? "", "id": p["id"] ?? "", "text": p["title"] ?? ""
            ])

        case "live:create":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = [
                "op": "create", "agent": p["agent"] ?? "", "project": p["project"] ?? "", "text": p["text"] ?? ""
            ]
            if let files = p["files"] as? [[String: Any]], !files.isEmpty { cmd["files"] = files }
            if let opts = p["options"] as? [String: Any] { cmd["options"] = opts }
            return try await relayForHost(host).callRaw(cmd)

        case "live:updateQueue":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            return try await relayForHost(host).callRaw([
                "op": "updateQueue", "agent": p["agent"] ?? "", "id": p["id"] ?? "",
                "itemId": p["itemId"] ?? "", "queueAction": p["queueAction"] ?? "", "text": p["text"] ?? ""
            ])

        case "live:answerQuestion":
            let p = args.first as? [String: Any] ?? [:]
            let host = p["host"] as? String ?? ""
            var cmd: [String: Any] = [
                "op": "answerQuestion",
                "agent": p["agent"] ?? "",
                "id": p["id"] ?? "",
                "callId": p["callId"] ?? "",
                "toolName": p["toolName"] ?? "",
                "answers": p["answers"] ?? []
            ]
            if let turn = p["expectedTurnId"] as? String { cmd["expectedTurnId"] = turn }
            return try await relayForHost(host).callRaw(cmd)

        case "stream:subscribe":
            let p = args.first as? [String: Any] ?? [:]
            subHost = p["host"] as? String
            subAgent = p["agent"] as? String
            subId = p["id"] as? String
            subAfter = p["after"] as? String
            if let h = subHost, let a = subAgent, let i = subId {
                visibleSessionKey = "\(h)\u{1F}\(a)\u{1F}\(i)"
                startActivePoll()
            }
            return true

        case "stream:unsubscribe":
            stopPolling()
            subHost = nil; subAgent = nil; subId = nil; subAfter = nil
            return true

        case "watcher:setVisible":
            visibleSessionKey = args.first as? String
            return true

        case "native:haptic":
            let style = (args.first as? String) ?? "light"
            if style == "success" {
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } else if style == "medium" {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            } else {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
            return true

        case "native:openPairing":
            onOpenPairing()
            return true

        case "native:openExternal":
            if let raw = args.first as? String, let url = URL(string: raw) {
                await UIApplication.shared.open(url)
            }
            return true

        case "team:list":
            guard let base = model.relay else { return [] }
            let routes = (try? await base.machines()) ?? []
            var allTeams: [[String: Any]] = []
            var workers: Set<String> = []
            var silentQWorkers: Set<String> = []
            for r in routes where r.online {
                if let res = try? await base.routed(r.id).callRaw(["op": "team", "action": "list", "payload": [:]]) as? [String: Any],
                   let list = res["teams"] as? [[String: Any]] {
                    for var t in list {
                        t["host"] = r.name
                        allTeams.append(t)
                        let parentFirst = ((t["questionPolicy"] as? String) ?? "parent_first") == "parent_first"
                        if let nodes = t["nodes"] as? [[String: Any]] {
                            for n in nodes where ((n["depth"] as? Int) ?? 0) >= 1 {
                                if let sk = n["sessionKey"] as? String {
                                    workers.insert(sk)
                                    if parentFirst { silentQWorkers.insert(sk) }
                                }
                                if let ag = n["agent"] as? String, let sid = n["sessionId"] as? String {
                                    let k = "\(r.name)\u{1F}\(ag)\u{1F}\(sid)"
                                    workers.insert(k)
                                    if parentFirst { silentQWorkers.insert(k) }
                                }
                            }
                        }
                    }
                }
            }
            teamWorkerKeys = workers
            teamSilentQuestionWorkerKeys = silentQWorkers
            return allTeams

        case "team:create", "team:addMember", "team:updateMember", "team:updateConfig", "team:removeMember", "team:pause", "team:resume", "team:extend", "team:extendNodes", "team:rename", "team:delete":
            let p = args.first as? [String: Any] ?? [:]
            let host = (p["host"] as? String) ?? ""
            let action = String(method.dropFirst("team:".count))
            let relay = try relayForHost(host)
            return try await relay.callRaw(["op": "team", "action": action, "payload": p])

        case "native:copyText":
            if let text = args.first as? String {
                UIPasteboard.general.string = text
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
            return true

        case "native:copyImage":
            if let src = args.first as? String, src.hasPrefix("data:"),
               let comma = src.firstIndex(of: ",") {
                let b64 = String(src[src.index(after: comma)...])
                if let data = Data(base64Encoded: b64), let img = UIImage(data: data) {
                    UIPasteboard.general.image = img
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    return true
                }
            }
            return false

        case "native:pickImages":
            return await presentPhotoPicker()

        case "native:pickFiles":
            return await presentDocumentPicker()

        case "native:exportMarkdown":
            if let content = args.dropFirst().first as? String {
                UIPasteboard.general.string = content
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
            return true

        default:
            return NSNull()
        }
    }

    // MARK: - Active Session Background Poller (incremental via `after` hash!)

    private func startActivePoll() {
        pollTask?.cancel()
        pollTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, let host = self.subHost, let agent = self.subAgent, let sid = self.subId else { return }
                let k = "\(host)\u{1F}\(agent)\u{1F}\(sid)"
                let intervalNs: UInt64 = self.runningKeys.contains(k) ? 2_800_000_000 : 8_000_000_000
                try? await Task.sleep(nanoseconds: intervalNs)
                guard !Task.isCancelled else { return }
                do {
                    var cmd: [String: Any] = ["op": "history", "agent": agent, "id": sid]
                    if let after = self.subAfter, !after.isEmpty { cmd["after"] = after }
                    let raw = try await self.relayForHost(host).callRaw(cmd)
                    if let dict = raw as? [String: Any] {
                        if let rev = dict["revision"] as? String { self.subAfter = rev }
                        if (dict["unchanged"] as? Bool) != true {
                            self.emit(event: "stream:history", payload: [
                                "host": host, "agent": agent, "id": sid, "data": dict
                            ])
                        }
                    }
                } catch {}
            }
        }
    }

    // MARK: - Native PHPickerViewController (HEIC/48MP -> crisp downscaled JPEG)

    private func presentPhotoPicker() async -> [[String: String]] {
        await withCheckedContinuation { cont in
            guard let top = topViewController() else {
                cont.resume(returning: [])
                return
            }
            imagePickerContinuation = cont
            var config = PHPickerConfiguration()
            config.selectionLimit = 4
            config.filter = .images
            let picker = PHPickerViewController(configuration: config)
            picker.delegate = self
            top.present(picker, animated: true)
        }
    }

    nonisolated func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        Task { @MainActor in
            picker.dismiss(animated: true)
            guard let cont = self.imagePickerContinuation else { return }
            self.imagePickerContinuation = nil
            if results.isEmpty {
                cont.resume(returning: [])
                return
            }
            var out: [[String: String]] = []
            for (idx, item) in results.prefix(4).enumerated() {
                if let img = await Self.loadImage(item.itemProvider),
                   let jpeg = Self.downscaleToJPEG(img) {
                    out.append([
                        "name": "photo-\(idx + 1).jpg",
                        "mediaType": "image/jpeg",
                        "data": jpeg.base64EncodedString()
                    ])
                }
            }
            cont.resume(returning: out)
        }
    }

    // MARK: - Native UIDocumentPickerViewController (Files / iCloud Drive / PDFs / Code)

    private func presentDocumentPicker() async -> [String: Any] {
        await withCheckedContinuation { cont in
            guard let top = topViewController() else {
                cont.resume(returning: ["images": [], "files": [], "skipped": []])
                return
            }
            filePickerContinuation = cont
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
            picker.allowsMultipleSelection = true
            picker.delegate = self
            top.present(picker, animated: true)
        }
    }

    nonisolated func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        Task { @MainActor in
            guard let cont = self.filePickerContinuation else { return }
            self.filePickerContinuation = nil
            var images: [[String: String]] = []
            var files: [[String: Any]] = []
            var skipped: [String] = []
            let maxBytes = 8 * 1024 * 1024
            let imgExts: Set<String> = ["png", "jpg", "jpeg", "webp", "gif"]
            for url in urls.prefix(6) {
                let name = url.lastPathComponent
                let ext = url.pathExtension.lowercased()
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                guard let data = try? Data(contentsOf: url) else {
                    skipped.append(name)
                    continue
                }
                if imgExts.contains(ext), let img = UIImage(data: data), let jpeg = Self.downscaleToJPEG(img) {
                    images.append(["name": name, "mediaType": "image/jpeg", "data": jpeg.base64EncodedString()])
                } else if data.count > maxBytes {
                    skipped.append("\(name)（移动端单文件限 8 MB）")
                } else {
                    let mime = UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
                    files.append([
                        "name": name,
                        "mediaType": mime,
                        "size": data.count,
                        "data": data.base64EncodedString()
                    ])
                }
            }
            cont.resume(returning: ["images": images, "files": files, "skipped": skipped])
        }
    }

    nonisolated func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        Task { @MainActor in
            guard let cont = self.filePickerContinuation else { return }
            self.filePickerContinuation = nil
            cont.resume(returning: ["images": [], "files": [], "skipped": []])
        }
    }

    private static func loadImage(_ provider: NSItemProvider) async -> UIImage? {
        await withCheckedContinuation { cont in
            if provider.canLoadObject(ofClass: UIImage.self) {
                provider.loadObject(ofClass: UIImage.self) { obj, _ in
                    cont.resume(returning: obj as? UIImage)
                }
            } else {
                cont.resume(returning: nil)
            }
        }
    }

    private static func downscaleToJPEG(_ image: UIImage, maxSide: CGFloat = 1800) -> Data? {
        let size = image.size
        let scale = min(1, maxSide / max(size.width, size.height))
        let target = CGSize(width: round(size.width * scale), height: round(size.height * scale))
        let renderer = UIGraphicsImageRenderer(size: target)
        let resized = renderer.image { _ in image.draw(in: CGRect(origin: .zero, size: target)) }
        return resized.jpegData(compressionQuality: 0.84)
    }

    private func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var vc = scenes.flatMap(\.windows).first(where: \.isKeyWindow)?.rootViewController
        while let presented = vc?.presentedViewController { vc = presented }
        return vc
    }

    // MARK: - JS Callback Dispatch

    private func resolve(id: Int, value: Any) {
        let json = encodeJSON(value)
        webView?.evaluateJavaScript("window.__onecodeResolve && window.__onecodeResolve(\(id), \(json));", completionHandler: nil)
    }

    private func reject(id: Int, message: String) {
        let json = encodeJSON(message)
        webView?.evaluateJavaScript("window.__onecodeReject && window.__onecodeReject(\(id), \(json));", completionHandler: nil)
    }

    private func emit(event: String, payload: Any) {
        let ev = encodeJSON(event)
        let data = encodeJSON(payload)
        webView?.evaluateJavaScript("window.__onecodeEmit && window.__onecodeEmit(\(ev), \(data));", completionHandler: nil)
    }

    private func encodeJSON(_ value: Any) -> String {
        if let str = value as? String,
           let d = try? JSONEncoder().encode(str),
           let s = String(data: d, encoding: .utf8) { return s }
        if let b = value as? Bool { return b ? "true" : "false" }
        if let n = value as? NSNumber { return n.stringValue }
        if JSONSerialization.isValidJSONObject(value),
           let d = try? JSONSerialization.data(withJSONObject: value),
           let s = String(data: d, encoding: .utf8) { return s }
        return "null"
    }
}

private struct OneCodeWebView: UIViewRepresentable {
    let bridge: MobileWebBridge
    let dark: Bool

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(OneCodeBundleSchemeHandler(), forURLScheme: "onecode")
        let ucc = WKUserContentController()
        ucc.add(bridge, name: "onecode")
        config.userContentController = ucc
        config.allowsInlineMediaPlayback = true

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.isOpaque = false
        wv.allowsBackForwardNavigationGestures = false
        wv.backgroundColor = dark ? UIColor(red: 0.047, green: 0.051, blue: 0.067, alpha: 1) : .systemBackground
        wv.scrollView.isScrollEnabled = false
        wv.scrollView.bounces = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        if #available(iOS 16.4, *) { wv.isInspectable = true }
        #endif
        bridge.webView = wv
        wv.load(URLRequest(url: URL(string: "onecode://app/index.html")!))
        return wv
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        uiView.backgroundColor = dark ? UIColor(red: 0.047, green: 0.051, blue: 0.067, alpha: 1) : .systemBackground
        bridge.notifyTheme(dark: dark)
    }
}

struct WebShellRootView: View {
    @StateObject private var model = WorkspaceModel()
    @StateObject private var bridgeHolder: BridgeBox
    @State private var showPairing = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var scenePhase

    @MainActor
    final class BridgeBox: ObservableObject {
        let bridge: MobileWebBridge
        init(model: WorkspaceModel) { self.bridge = MobileWebBridge(model: model) }
    }

    @MainActor
    init() {
        let m = WorkspaceModel()
        _model = StateObject(wrappedValue: m)
        _bridgeHolder = StateObject(wrappedValue: BridgeBox(model: m))
    }

    var body: some View {
        Group {
            if model.relay == nil {
                NavigationStack {
                    PairingView(model: model) {
                        showPairing = false
                    }
                }
            } else {
                OneCodeWebView(bridge: bridgeHolder.bridge, dark: scheme == .dark)
                    .ignoresSafeArea(.container, edges: [.top, .bottom])
            }
        }
        .onAppear {
            bridgeHolder.bridge.onOpenPairing = { showPairing = true }
        }
        .onOpenURL { url in
            bridgeHolder.bridge.handleDeepLink(url)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, model.relay != nil {
                bridgeHolder.bridge.reloadSessions()
            }
        }
        .sheet(isPresented: $showPairing) {
            NavigationStack {
                VStack(spacing: 0) {
                    PairingView(model: model) {
                        showPairing = false
                        bridgeHolder.bridge.reloadSessions()
                    }
                    if model.relay != nil {
                        Button(role: .destructive) {
                            model.unpair()
                            showPairing = false
                        } label: {
                            Text("断开当前设备配对").font(.subheadline.weight(.medium)).padding(.vertical, 12)
                        }
                    }
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { showPairing = false }
                    }
                }
            }
        }
    }
}
