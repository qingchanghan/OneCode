import AppKit
import SwiftUI

extension Notification.Name { static let oneCodeTour = Notification.Name("OneCodeTour") }

/// Scripted UI tour for development screenshots, independent of screen-recording
/// permission: windows draw themselves into bitmaps.
///
///     OneCode --tour <dir> "wait:8;shot:home;select:2;wait:3;shot:conversation;settings;wait:1;shot:model"
///
/// Commands: wait:<seconds>, shot:<name>, size:<w>x<h>, appearance:dark|light, and
/// anything else is posted to the views (select, grouped, new, settings, details, …).
enum SnapshotTour {
    static var requested: Bool { CommandLine.arguments.contains("--tour") }

    static func startIfRequested() {
        let args = CommandLine.arguments
        guard let i = args.firstIndex(of: "--tour"), i + 2 < args.count else { return }
        let dir = URL(fileURLWithPath: args[i + 1])
        let script = args[i + 2].split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }
        Task { @MainActor in
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try? await Task.sleep(nanoseconds: 600_000_000)
            for step in script where !step.isEmpty {
                let parts = step.split(separator: ":", maxSplits: 1).map(String.init)
                let command = parts[0], argument = parts.count > 1 ? parts[1] : ""
                switch command {
                case "wait": try? await Task.sleep(nanoseconds: UInt64((Double(argument) ?? 1) * 1_000_000_000))
                case "shot": capture(dir.appendingPathComponent(argument + ".png"))
                case "size":
                    let wh = argument.split(separator: "x").compactMap { Double($0) }
                    if wh.count == 2, let window = mainWindow {
                        var frame = window.frame; frame.size = CGSize(width: wh[0], height: wh[1])
                        window.setFrame(frame, display: true)
                    }
                case "theme": AppAppearance.set(argument)     // the same path as the setting and menu
                case "freeze": usleep(UInt32((Double(argument) ?? 5) * 1_000_000))   // watchdog self-test: block the main thread
                case "appearance":
                    NSApp.appearance = NSAppearance(named: argument == "dark" ? .darkAqua : .aqua)
                default:
                    NotificationCenter.default.post(name: .oneCodeTour, object: nil, userInfo: ["command": command, "argument": argument])
                }
                try? await Task.sleep(nanoseconds: 150_000_000)
            }
            NSApp.terminate(nil)
        }
    }

    @MainActor private static var mainWindow: NSWindow? {
        NSApp.windows.filter { $0.isVisible && $0.className.contains("Window") && !$0.className.contains("Popover") }
            .max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    }

    /// Draws the main window and every visible child (popovers, sheets, menus) at
    /// their on-screen positions into one PNG.
    @MainActor static func capture(_ url: URL) {
        if ProcessInfo.processInfo.environment["ONECODE_TOUR_DEBUG"] != nil {
            for w in NSApp.windows { print("window", w.className, w.isVisible, w.level.rawValue, w.frame) }
        }
        let windows = NSApp.windows.filter { $0.isVisible && $0.frame.width > 8 && $0.frame.height > 8 }
            .sorted { a, b in
                // Popovers are child windows whose ordering index is unreliable: always draw them last.
                let pa = a.className.contains("Popover"), pb = b.className.contains("Popover")
                if pa != pb { return pb }
                return a.level.rawValue == b.level.rawValue ? a.orderedIndex > b.orderedIndex : a.level.rawValue < b.level.rawValue
            }
        guard let main = mainWindow else { return }
        let bounds = windows.reduce(main.frame) { $0.union($1.frame) }
        let scale = main.backingScaleFactor
        guard let canvas = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(bounds.width * scale), pixelsHigh: Int(bounds.height * scale),
                                            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return }
        canvas.size = bounds.size
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: canvas)
        NSColor.clear.set(); bounds.offsetBy(dx: -bounds.minX, dy: -bounds.minY).fill()
        for window in windows {
            guard let view = window.contentView?.superview ?? window.contentView,
                  let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { continue }
            view.cacheDisplay(in: view.bounds, to: rep)
            let origin = CGPoint(x: window.frame.minX - bounds.minX, y: window.frame.minY - bounds.minY)
            if window != main, !window.isSheet, window.level.rawValue <= main.level.rawValue, !window.className.contains("Popover") {
                // A separate window (Settings): saved on its own next to the main shot.
                let extra = url.deletingPathExtension().appendingPathExtension("window\(windows.firstIndex(of: window) ?? 0).png")
                try? rep.representation(using: .png, properties: [:])?.write(to: extra)
                continue
            }
            rep.draw(in: CGRect(origin: origin, size: window.frame.size), from: .zero, operation: .sourceOver, fraction: 1,
                     respectFlipped: true, hints: nil)
        }
        NSGraphicsContext.restoreGraphicsState()
        try? canvas.representation(using: .png, properties: [:])?.write(to: url)
        print("tour shot", url.lastPathComponent)
    }
}
