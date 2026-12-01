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
