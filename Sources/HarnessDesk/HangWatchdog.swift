import AppKit
import Foundation

/// Notices when the main thread stops responding and records where it is stuck.
///
/// A background thread asks the main thread to answer every half second. If no answer comes for
/// 3 seconds, it runs the system `sample` tool on this process for a few seconds and keeps the
/// report in ~/Library/Logs/OneCode. Every hang so far (animation loops, layout loops, a 30 s
/// service call) was only found by sampling the live process; now the evidence is kept by itself.
final class HangWatchdog: @unchecked Sendable {
    static let shared = HangWatchdog()
    private let lock = NSLock()
    private var lastBeat = Date()
    private var lastReport = Date.distantPast
    private var started = false

    static var folder: URL {
        FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Logs/OneCode")
    }

    func start() {
        lock.lock(); defer { lock.unlock() }
        guard !started else { return }
        started = true
        let thread = Thread { [weak self] in self?.watch() }
        thread.name = "OneCode hang watchdog"
        thread.qualityOfService = .utility
        thread.start()
    }

    private func beat() { lock.lock(); lastBeat = Date(); lock.unlock() }

    private func watch() {
        while true {
            DispatchQueue.main.async { [weak self] in self?.beat() }
            Thread.sleep(forTimeInterval: 0.5)
            lock.lock()
            let stalled = Date().timeIntervalSince(lastBeat)
            let quiet = Date().timeIntervalSince(lastReport)
            lock.unlock()
            // One report per minute is enough to diagnose; avoid piling up samples during a long hang.
            guard stalled > 3, quiet > 60 else { continue }
            lock.lock(); lastReport = Date(); lock.unlock()
            record(stalled: stalled)
        }
    }

    private func record(stalled: Double) {
        let folder = Self.folder
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        let file = folder.appendingPathComponent("hang-\(stamp).txt")
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/sample")
        process.arguments = [String(ProcessInfo.processInfo.processIdentifier), "3", "-mayDie", "-file", file.path]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try? process.run()
        process.waitUntilExit()
        // Keep the newest 20 reports.
        if let names = try? FileManager.default.contentsOfDirectory(atPath: folder.path) {
            for old in names.filter({ $0.hasPrefix("hang-") }).sorted().dropLast(20) {
                try? FileManager.default.removeItem(at: folder.appendingPathComponent(old))
            }
        }
        print("hang watchdog: main thread unresponsive for \(Int(stalled)) s, sampled to \(file.path)")
    }
}
