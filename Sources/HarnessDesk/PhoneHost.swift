import AppKit
import Foundation

/// The phone host this Mac runs (a LaunchAgent around mobile/host.py). It used to keep
/// whatever copy of the scripts it was installed with; now every OneCode launch brings it
/// up to date with the engine bundled in the app and restarts it when something changed.
enum PhoneHost {
    static let label = "dev.harnessdesk.mobile-host"
    static var home: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("HarnessDeskHost")
    }
    static var installed: Bool { FileManager.default.fileExists(atPath: home.appendingPathComponent("host.json").path) }

    enum State: Equatable { case notInstalled, running(String), stopped(String) }

    /// Copies bundled scripts over older ones; returns the names that changed.
    @discardableResult static func sync() -> [String] {
        guard installed, let resources = Bundle.main.resourceURL else { return [] }
        let engine = resources.appendingPathComponent("Engine"), mobile = resources.appendingPathComponent("MobileHost")
        var pairs = [(URL, URL)]()
        for name in ["host.mjs", "live.py", "hdesk.py", "claude_meter.py", "rthprice.py"] {
            pairs.append((engine.appendingPathComponent(name), home.appendingPathComponent("Sources/HarnessDesk/Resources/" + name)))
        }
        pairs.append((mobile.appendingPathComponent("host.py"), home.appendingPathComponent("mobile/host.py")))
        var changed = [String]()
        let fm = FileManager.default
        for (from, to) in pairs {
            guard let new = try? Data(contentsOf: from) else { continue }
            if (try? Data(contentsOf: to)) == new { continue }
            try? fm.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
            let staging = to.appendingPathExtension("new")
            do {
                try new.write(to: staging, options: .atomic)
                _ = try? fm.removeItem(at: to)
                try fm.moveItem(at: staging, to: to)
                changed.append(to.lastPathComponent)
            } catch { try? fm.removeItem(at: staging) }
        }
        if !changed.isEmpty { restart() }
        return changed
    }

    struct RemoteResult: Decodable { let host: String; let running: Bool; let root, args: String?; let updated: [String]?; let restarted: Bool? }

    /// Same for SSH dev machines that run a phone service: send changed files, the service restarts itself.
    static func syncRemotes(_ hosts: [String]) async {
        guard let resources = Bundle.main.resourceURL else { return }
        // hdesk.py expects the repository layout; stage the bundled files that way.
        let stage = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("OneCode/phone-source")
        let fm = FileManager.default
        try? fm.removeItem(at: stage)
        let engine = stage.appendingPathComponent("Sources/HarnessDesk/Resources"), mobile = stage.appendingPathComponent("mobile")
        try? fm.createDirectory(at: engine, withIntermediateDirectories: true)
        try? fm.createDirectory(at: mobile, withIntermediateDirectories: true)
        for name in ["host.mjs", "live.py", "hdesk.py", "claude_meter.py", "rthprice.py"] {
            try? fm.copyItem(at: resources.appendingPathComponent("Engine/" + name), to: engine.appendingPathComponent(name))
        }
        try? fm.copyItem(at: resources.appendingPathComponent("MobileHost/host.py"), to: mobile.appendingPathComponent("host.py"))
        var notes = [String: String]()
        // Where each machine's service lives, so a stopped service can still be repaired next time.
        var known = (UserDefaults.standard.dictionary(forKey: "phone.remoteRoots") as? [String: [String]]) ?? [:]
        for host in hosts where host != "local" {
            do {
                let hint = known[host].map { ["--root", $0[0], "--args", $0.count > 1 ? $0[1] : ""] } ?? []
                let result: RemoteResult = try await Worker.call(["--host", host, "sync-phone-host", stage.path] + hint)
                if let root = result.root { known[host] = [root, result.args ?? ""] }
                notes[host] = !result.running ? "未运行手机服务"
                    : (result.updated ?? []).isEmpty ? "手机服务已是最新" : "已更新 \(result.updated!.count) 个文件"
            } catch { notes[host] = "检查失败：" + error.localizedDescription.prefix(120) }
        }
        UserDefaults.standard.set(notes, forKey: "phone.remoteSync")
        UserDefaults.standard.set(known, forKey: "phone.remoteRoots")
    }

    static func restart() {
        run("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(label)"])
    }

    static func state() -> State {
        guard installed else { return .notInstalled }
        let out = run("/bin/launchctl", ["print", "gui/\(getuid())/\(label)"])
        let last = (try? String(contentsOf: home.appendingPathComponent("host.log"), encoding: .utf8))?
            .split(separator: "\n").last.map(String.init) ?? ""
        if out.contains("state = running") { return .running(last) }
        return .stopped(last)
    }

    @discardableResult private static func run(_ tool: String, _ args: [String]) -> String {
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: tool); process.arguments = args
        process.standardOutput = pipe; process.standardError = pipe
        guard (try? process.run()) != nil else { return "" }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(data: data, encoding: .utf8) ?? ""
    }
}
