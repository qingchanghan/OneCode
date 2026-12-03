import AppKit
import SwiftUI
import UserNotifications

/// Tracks conversations whose native agent is mid-turn, keeps checking the ones
/// that are not on screen, and tells the user when a reply has finished.
@MainActor final class RunWatcher: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = RunWatcher()
    @Published private(set) var running = Set<String>() {
        // The Dock icon shows how many conversations are still working.
        didSet {
            let show = UserDefaults.standard.object(forKey: "dock.badge") as? Bool ?? true
            NSApp.dockTile.badgeLabel = running.isEmpty || !show ? nil : String(running.count)
        }
    }
    private var sessions = [String: Session]()
    private var visible: String?
    private var loop: Task<Void, Never>?
    private var asked = false

    override init() {
        super.init()
        if !SnapshotTour.requested { UNUserNotificationCenter.current().delegate = self }
    }

    /// Called by the open conversation with each fresh status reading.
    func observe(_ session: Session, running isRunning: Bool, lastReply: String? = nil) {
        let key = session.key
        if isRunning {
            if running.insert(key).inserted { sessions[key] = session; askPermission() }
            startLoop()
        } else if running.remove(key) != nil {
            sessions[key] = nil
            finished(session, reply: lastReply)
        }
    }

    func setVisible(_ key: String?) { visible = key }

    /// Probes recently active sessions across hosts in one batched ~50 ms RPC per host so the sidebar
    /// "回复中 (N)" count and spinners light up immediately on launch without clicking into each session.
    func probeRecent(_ allSessions: [Session]) {
        let cutoff = Date().timeIntervalSince1970 * 1000 - 25 * 60 * 1000
        let candidates = allSessions.filter { $0.canControl && $0.updated >= cutoff }
        guard !candidates.isEmpty else { return }
        let byHost = Dictionary(grouping: candidates, by: \.host)
        Task { [weak self] in
            for (host, group) in byHost {
                let sample = Array(group.prefix(12))
                guard let map = await HostConnectionPool.shared.batchStatus(
                    host: host, sessions: sample.map { ($0.agent, $0.id) }
                ) else { continue }
                guard let self else { return }
                for s in sample {
                    let isRunning = map[s.key] == true
                    if isRunning {
                        if self.running.insert(s.key).inserted { self.sessions[s.key] = s; self.askPermission() }
                        self.startLoop()
                    } else if self.running.remove(s.key) != nil {
                        self.sessions[s.key] = nil
                    }
                }
            }
        }
    }

    private func startLoop() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 6_000_000_000)
                guard let self else { return }
                let pending = self.sessions.values.filter { $0.key != self.visible }
                if self.running.isEmpty { self.loop = nil; return }
                let byHost = Dictionary(grouping: pending, by: \.host)
                for (host, group) in byHost {
                    guard let map = await HostConnectionPool.shared.batchStatus(
                        host: host, sessions: group.map { ($0.agent, $0.id) }
                    ) else { continue }
                    for session in group {
                        if map[session.key] == false && self.running.contains(session.key) {
                            self.running.remove(session.key); self.sessions[session.key] = nil
                            self.finished(session, reply: nil)
                        }
                    }
                }
            }
        }
    }

    private func askPermission() {
        guard !asked, !SnapshotTour.requested else { return }
        asked = true
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    private func finished(_ session: Session, reply: String?) {
        let onScreen = NSApp.isActive && visible == session.key
        guard !onScreen, UserDefaults.standard.object(forKey: "notify.replies") as? Bool ?? true else { return }
        if SnapshotTour.requested { print("tour notify", session.shortTitle, "|", (reply ?? "").prefix(40)); return }
        let content = UNMutableNotificationContent()
        content.title = session.shortTitle
        content.subtitle = session.agent + " · " + session.machine + " 已完成"
        if let reply, !reply.isEmpty { content.body = String(Markdown.plainText(reply).prefix(180)) }
        content.sound = .default
        content.userInfo = ["key": session.key]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: session.key + "." + UUID().uuidString, content: content, trigger: nil))
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completion: @escaping () -> Void) {
        let key = response.notification.request.content.userInfo["key"] as? String ?? ""
        Task { @MainActor in
            NSApp.activate(ignoringOtherApps: true)
            NotificationCenter.default.post(name: .oneCodeTour, object: nil, userInfo: ["command": "openKey", "argument": key])
            completion()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completion: @escaping (UNNotificationPresentationOptions) -> Void) {
        completion([.banner, .sound])
    }
}
