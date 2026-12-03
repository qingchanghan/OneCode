import Foundation

enum BrowseMode: String, CaseIterable {
    case machine = "机器", agent = "Agent", project = "项目"
    var symbol: String {
        switch self { case .machine: return "desktopcomputer"; case .agent: return "command"; case .project: return "folder" }
    }
}

struct BrowseOrder: RawRepresentable, Equatable {
    private(set) var levels: [BrowseMode]

    // Single values are the saved preferences from older releases.
    init?(rawValue: String) {
        let parts = rawValue.components(separatedBy: "|")
        let decoded = parts.compactMap(BrowseMode.init(rawValue:))
        guard !decoded.isEmpty, decoded.count == parts.count, Set(decoded).count == decoded.count else { return nil }
        levels = decoded
    }

    init(_ first: BrowseMode) { levels = [first] }
    var rawValue: String { levels.map(\.rawValue).joined(separator: "|") }

    mutating func toggle(_ level: BrowseMode) {
        if let index = levels.firstIndex(of: level) {
            if levels.count > 1 { levels.remove(at: index) }
        } else { levels.append(level) }
    }
}

protocol LibrarySession {
    var agent: String { get }
    var id: String { get }
    var title: String { get }
    var project: String { get }
    var updated: Double { get }
    var archived: Bool? { get }
    var subagent: Bool? { get }
}

extension LibrarySession {
    var shortTitle: String {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.isEmpty || clean == id { return "未命名会话 · " + id.suffix(8) }
        return TitleSpacing.apply(clean.split(whereSeparator: \.isNewline).first.map(String.init) ?? clean)
    }
    func matches(_ query: String, host: String) -> Bool {
        query.isEmpty || [title, id, project, agent, host].contains { $0.localizedCaseInsensitiveContains(query) }
    }
    var folderName: String { project.isEmpty ? "无项目" : URL(fileURLWithPath: project).lastPathComponent }
}

struct LibraryGroup<Item: LibrarySession>: Identifiable {
    struct Key: Hashable { let mode: BrowseMode; let host: String; let value: String }
    let id: [Key]
    let mode: BrowseMode
    let title: String
    let detail: String
    let items: [Item]
    let children: [Self]

    static func make(_ sessions: [Item], order: BrowseOrder, search: String, host: (Item) -> String) -> [Self] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let matching = sessions.filter { s in
            s.matches(query, host: host(s))
        }.sorted {
            if $0.updated == $1.updated { return (host($0), $0.agent, $0.id) < (host($1), $1.agent, $1.id) }
            return $0.updated > $1.updated
        }
        func build(_ rows: [Item], at depth: Int, parent: [Key]) -> [Self] {
            guard depth < order.levels.count else { return [] }
            let mode = order.levels[depth]
            let groups = Dictionary(grouping: rows) { s in
                switch mode {
                case .machine: return Key(mode: mode, host: host(s), value: host(s))
                case .agent: return Key(mode: mode, host: "", value: s.agent)
                case .project: return Key(mode: mode, host: host(s), value: s.project)
                }
            }
            return groups.map { key, items in
                let path = parent + [key]
                let title = mode == .project ? items[0].folderName : key.value
                let detail = mode == .project ? [key.host, key.value].filter { !$0.isEmpty }.joined(separator: " · ") : ""
                return Self(id: path, mode: mode, title: title, detail: detail, items: items,
                            children: build(items, at: depth + 1, parent: path))
            }.sorted {
                let a = $0.items[0].updated, b = $1.items[0].updated
                if a != b { return a > b }
                return ($0.title, $0.detail) < ($1.title, $1.detail)
            }
        }
        return build(matching, at: 0, parent: [])
    }
}

struct ActivityBlock: Identifiable {
    let id: Int
    let events: [Event]
    let isProcess: Bool
    /// Grouped steps for process blocks, computed once when the block is built (avoids repeated grouping per render).
    let steps: [ActivityStep]
    var durationMs: Int?

    init(id: Int, events: [Event], isProcess: Bool, durationMs: Int? = nil) {
        self.id = id; self.events = events; self.isProcess = isProcess; self.durationMs = durationMs
        self.steps = isProcess ? ActivityStep.group(events: events, startId: id) : []
    }

    /// True when this process block contains only native context wrappers (instructions / environment).
    var isContextOnly: Bool {
        isProcess && !events.isEmpty && events.allSatisfy { $0.isContextWrapper }
    }

    /// Best duration for this block: native turn duration, timestamp span across events, or sum of step durations.
    var effectiveDurationMs: Int? {
        if let ms = durationMs, ms >= 0 { return ms }
        let times = events.compactMap(\.at).filter { $0 > 0 }
        if let first = times.min(), let last = times.max(), last > first { return Int(last - first) }
        let stepDurations = steps.compactMap(\.durationMs)
        if !stepDurations.isEmpty { return stepDurations.reduce(0, +) }
        return nil
    }

    var durationText: String? {
        guard let ms = effectiveDurationMs, ms >= 0 else { return nil }
        return Self.formatDuration(ms)
    }

    /// Unified Chinese duration format everywhere: "0.1 秒" / "18 秒" / "5 分" / "2 分 26 秒" (Item 8).
    static func formatDuration(_ ms: Int) -> String {
        if ms < 1000 { return String(format: "%.1f 秒", max(0.1, Double(ms) / 1000)) }
        if ms < 10_000 {
            let tenths = (ms + 50) / 100
            return tenths % 10 == 0 ? "\(tenths / 10) 秒" : String(format: "%.1f 秒", Double(tenths) / 10)
        }
        let seconds = ms / 1000
        if seconds < 60 { return "\(seconds) 秒" }
        let mins = seconds / 60, rem = seconds % 60
        return rem == 0 ? "\(mins) 分" : "\(mins) 分 \(rem) 秒"
    }

    /// Internal runtime housekeeping tools hidden from the user timeline (Item 3).
    static func isHiddenInternal(_ event: Event) -> Bool {
        if event.activityType == "clock" { return true }
        let t = event.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if event.kind == "tool" && (t == #"{"page_id":null}"# || t.hasPrefix("Companion Page snapshot")) { return true }
        let name = (event.toolName ?? "").lowercased()
        if name.contains("companion_page") || name == "get_companion_page" { return true }
        return false
    }

    static func timeline(_ items: [Event], start: Int) -> [Self] {
        var blocks = [Self]()
        var pending = [Event]()
        var first = start
        func flush() {
            if !pending.isEmpty { blocks.append(Self(id: first, events: pending, isProcess: true)); pending.removeAll(keepingCapacity: true) }
        }
        for (index, event) in items.enumerated() {
            if isHiddenInternal(event) { continue }
            let position = start + index
            if event.isActivity {
                // Keep context-wrapper groups separate from tool execution runs so they can attach to the user bubble.
                if let previous = pending.last, previous.turnId != event.turnId || previous.isContextWrapper != event.isContextWrapper { flush() }
                if pending.isEmpty { first = position }
                pending.append(event)
            } else {
                flush()
                blocks.append(Self(id: position, events: [event], isProcess: false))
            }
        }
        flush()
        // Attach turn duration to the final tool run of each turn (earlier runs in the same turn
        // compute their own timestamp span via `effectiveDurationMs`).
        var timed = Set<String>()
        for i in blocks.indices.reversed() where blocks[i].isProcess && !blocks[i].isContextOnly {
            guard let event = blocks[i].events.first, let turn = event.turnId,
                  let ms = event.turnDurationMs, timed.insert(turn).inserted else { continue }
            blocks[i].durationMs = ms
        }
        return blocks
    }
}

/// Unwraps Codex JS exec wrappers (`tools.exec_command`, `tools.write_stdin`, `// @exec:`),
/// extracts clean shell commands + workdir, and builds human-readable titles for heredocs/scripts.
enum ToolCommand {
    enum Kind: Equatable { case shell, wait(ms: Int?), stdin, raw }
    struct Parsed: Equatable {
        let kind: Kind
        let shell: String
        let workdir: String?
        let title: String
        let isMonospaceTitle: Bool
        let isFileWrite: Bool
    }

    private final class ParsedBox { let value: Parsed; init(_ v: Parsed) { value = v } }
    private static let parseCache: NSCache<NSString, ParsedBox> = { let c = NSCache<NSString, ParsedBox>(); c.countLimit = 1200; return c }()
    private static let rxDirectiveYield = try! NSRegularExpression(pattern: #""yield_time_ms"\s*:\s*(\d+)"#)
    private static let rxWriteYield = try! NSRegularExpression(pattern: #"yield_time_ms\s*:\s*(\d+)"#)
    private static let rxFileHeredocs = [
        try! NSRegularExpression(pattern: #"(?:^|&&\s*|;\s*)cat\s+>>?\s*['"]?([^\s'"<>]+)['"]?\s*<<-?\s*['"]?([A-Za-z0-9_]+)['"]?"#),
        try! NSRegularExpression(pattern: #"(?:^|&&\s*|;\s*)cat\s+<<-?\s*['"]?([A-Za-z0-9_]+)['"]?\s*>>?\s*['"]?([^\s'"<>]+)['"]?"#),
        try! NSRegularExpression(pattern: #"(?:^|&&\s*|;\s*)tee\s+(?:-a\s+)?['"]?([^\s'"<>]+)['"]?\s*<<-?\s*['"]?([A-Za-z0-9_]+)['"]?"#),
    ]
    private static let rxInterpHeredoc = try! NSRegularExpression(pattern: #"\b(python3?|node|bash|sh|zsh|ruby|perl)\b[^<\n]*<<-?\s*['"]?([A-Za-z0-9_]+)['"]?"#)
    private static let rxCmdProp = try! NSRegularExpression(pattern: #"\bcmd\s*:\s*(["'`])"#)
    private static let rxCharsProp = try! NSRegularExpression(pattern: #"\bchars\s*:\s*(["'`])"#)
    private static let rxWorkdirProp = try! NSRegularExpression(pattern: #"\bworkdir\s*:\s*(["'`])"#)
    private static let rxMappedArr = try! NSRegularExpression(pattern: #"\[([^\]]+)\]\s*\.map\s*\("#)
    private static let rxBindings = [
        try! NSRegularExpression(pattern: #"(?:const|let|var|,)\s*([A-Za-z_]\w*)\s*=\s*["']([^"'\n]+)["']"#),
        try! NSRegularExpression(pattern: #"store\(\s*["']([^"']+)["']\s*,\s*["']([^"'\n]+)["']\s*\)"#),
    ]
    private static let rxWorkdirVar = try! NSRegularExpression(pattern: #"\bworkdir\s*:\s*(?:load\(\s*["']([^"']+)["']\s*\)|([A-Za-z_]\w*))"#)
    private static let rxLoadHelper = try! NSRegularExpression(pattern: #"\$\{\s*load\(\s*["']([^"']+)["']\s*\)\s*\}"#)

    static func parse(_ raw: String, fallbackSubject: String? = nil) -> Parsed {
        let cacheKey = (fallbackSubject.map { raw + "\u{1f}" + $0 } ?? raw) as NSString
        if let hit = parseCache.object(forKey: cacheKey) { return hit.value }
        let parsed = parseUncached(raw, fallbackSubject: fallbackSubject)
        parseCache.setObject(ParsedBox(parsed), forKey: cacheKey)
        return parsed
    }

    private static func parseUncached(_ raw: String, fallbackSubject: String? = nil) -> Parsed {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // 1. Strip internal `// @exec: {...}` directive lines, remembering yield_time_ms if any.
        var directiveYield: Int?
        var keptLines = [String]()
        for line in trimmed.components(separatedBy: .newlines) {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("// @exec:") || t.hasPrefix("//@exec:") {
                if let ms = firstInt(in: t, rx: rxDirectiveYield) { directiveYield = ms }
                continue
            }
            keptLines.append(line)
        }
        let body = keptLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)

        // 2. Empty after stripping directive → wait step.
        if body.isEmpty {
            let label = formatWait(directiveYield)
            return Parsed(kind: .wait(ms: directiveYield), shell: "", workdir: nil, title: label, isMonospaceTitle: false, isFileWrite: false)
        }

        // 3. `tools.write_stdin(...)` without `exec_command`: wait or stdin input.
        if body.contains("write_stdin") && !body.contains("exec_command") {
            let yieldMs = firstInt(in: body, rx: rxWriteYield) ?? directiveYield
            let chars = extractAllStringProps(in: body, rx: rxCharsProp).first ?? ""
            if chars.isEmpty {
                let label = yieldMs.map { "等待终端输出 · \(formatSeconds($0))" } ?? "等待终端输出"
                return Parsed(kind: .wait(ms: yieldMs), shell: "", workdir: nil, title: label, isMonospaceTitle: false, isFileWrite: false)
            }
            let one = firstMeaningfulLine(chars) ?? chars
            return Parsed(kind: .stdin, shell: chars, workdir: nil, title: "终端输入：\(one)", isMonospaceTitle: false, isFileWrite: false)
        }

        // 4. Codex JS wrapper: `tools.exec_command({workdir:..., cmd:...})` or `[...].map(cmd => tools.exec_command(...))`.
        if body.contains("exec_command") {
            let bindings = extractBindings(in: body)
            let workdir = extractWorkdir(in: body, bindings: bindings)
            var commands = extractAllStringProps(in: body, rx: rxCmdProp)
            if commands.isEmpty { commands = extractMappedArrayCommands(in: body) }
            let joined = commands.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawShell: String
            if !joined.isEmpty {
                rawShell = joined
            } else if let fb = fallbackSubject?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !fb.isEmpty, !fb.contains("tools."), !fb.contains("@exec") {
                rawShell = fb
            } else {
                rawShell = body
            }
            // Replace JS template-literal helpers like `${load("ss")}` with shell variables (`$ss`) so `load(` never leaks.
            let cleanShell = cleanTemplateHelpers(rawShell, bindings: bindings)
            let summary = smartShellTitle(cleanShell)
            return Parsed(kind: .shell, shell: cleanShell, workdir: workdir, title: summary.title,
                          isMonospaceTitle: summary.monospace, isFileWrite: summary.isFileWrite)
        }

        // 5. Plain shell command.
        let summary = smartShellTitle(body)
        return Parsed(kind: .shell, shell: body, workdir: nil, title: summary.title,
                      isMonospaceTitle: summary.monospace, isFileWrite: summary.isFileWrite)
    }

    static func smartShellTitle(_ shell: String) -> (title: String, monospace: Bool, isFileWrite: Bool) {
        let lines = shell.components(separatedBy: .newlines)
        // Check for heredoc writing a file or running an interpreter near the start of the script.
        for (idx, line) in lines.prefix(6).enumerated() {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.isEmpty || isBoilerplate(t) { continue }
            // File write heredoc: `cat > file <<'EOF'`, `cat <<'EOF' > file`, `tee file <<'EOF'`
            if let fileWrite = matchFileHeredoc(t) {
                let count = heredocBodyCount(lines: lines, startAfter: idx, delimiter: fileWrite.delimiter)
                let base = fileWrite.path.split(separator: "/").last.map(String.init) ?? fileWrite.path
                let suffix = count > 0 ? " · \(count) 行" : ""
                return ("写入 \(base)\(suffix)", false, true)
            }
            // Interpreter heredoc: `python3 - <<'PY'`, `node - <<'JS'`, `bash <<'SH'`
            if let interp = matchInterpreterHeredoc(t) {
                let count = heredocBodyCount(lines: lines, startAfter: idx, delimiter: interp.delimiter)
                let suffix = count > 0 ? " · \(count) 行" : ""
                return ("运行 \(interp.label) 脚本\(suffix)", false, false)
            }
            break
        }
        // Otherwise pick the first non-boilerplate meaningful line.
        let first = firstMeaningfulLine(shell) ?? lines.first?.trimmingCharacters(in: .whitespaces) ?? shell
        return (first, true, false)
    }

    private static func isBoilerplate(_ t: String) -> Bool {
        if t.hasPrefix("#") { return true }
        let lower = t.lowercased()
        if lower == "set -e" || lower == "set -u" || lower == "set -eu" || lower == "set -ex"
            || lower == "set -eux" || lower == "set -euo pipefail" || lower == "set -eo pipefail"
            || lower.hasPrefix("set -o ") || lower.hasPrefix("shopt ") { return true }
        if t == #"cd "$(dirname "$0")""# || t == "cd '$(dirname \"$0\")'" { return true }
        return false
    }

    private static func firstMeaningfulLine(_ text: String) -> String? {
        for raw in text.prefix(1500).components(separatedBy: .newlines) {
            let t = raw.trimmingCharacters(in: .whitespaces)
            if t.isEmpty || isBoilerplate(t) { continue }
            return t
        }
        return text.prefix(400).components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
    }

    private static func matchFileHeredoc(_ line: String) -> (path: String, delimiter: String)? {
        guard line.contains("<<") else { return nil }
        for (i, rx) in rxFileHeredocs.enumerated() {
            guard let m = rx.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
                  let r1 = Range(m.range(at: 1), in: line), let r2 = Range(m.range(at: 2), in: line) else { continue }
            let a = String(line[r1]), b = String(line[r2])
            return i == 1 ? (b, a) : (a, b)
        }
        return nil
    }

    private static func matchInterpreterHeredoc(_ line: String) -> (label: String, delimiter: String)? {
        guard line.contains("<<") else { return nil }
        guard let m = rxInterpHeredoc.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
              let r1 = Range(m.range(at: 1), in: line), let r2 = Range(m.range(at: 2), in: line) else { return nil }
        let cmd = String(line[r1]).lowercased(), delim = String(line[r2])
        let label: String
        if cmd.hasPrefix("python") { label = "Python" }
        else if cmd == "node" { label = "Node.js" }
        else if cmd == "ruby" { label = "Ruby" }
        else if cmd == "perl" { label = "Perl" }
        else { label = "Shell" }
        return (label, delim)
    }

    private static func heredocBodyCount(lines: [String], startAfter idx: Int, delimiter: String) -> Int {
        var count = 0
        for line in lines.dropFirst(idx + 1) {
            if line.trimmingCharacters(in: .whitespaces) == delimiter { break }
            count += 1
        }
        return count
    }

    private static func formatWait(_ ms: Int?) -> String {
        guard let ms, ms > 0 else { return "等待" }
        return "等待 \(formatSeconds(ms))"
    }

    private static func formatSeconds(_ ms: Int) -> String {
        if ms < 1000 { return "\(ms) 毫秒" }
        let s = Double(ms) / 1000
        return s.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(s)) 秒" : String(format: "%.1f 秒", s)
    }

    private static func firstInt(in text: String, rx: NSRegularExpression) -> Int? {
        guard let m = rx.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let r = Range(m.range(at: 1), in: text) else { return nil }
        return Int(text[r])
    }

    /// Reads JS string literal starting at `quoteIndex` (which must be `"`, `'`, or `` ` ``).
    private static func readJSString(_ s: String, from quoteIndex: String.Index) -> (value: String, end: String.Index)? {
        let quote = s[quoteIndex]
        guard quote == "\"" || quote == "'" || quote == "`" else { return nil }
        var i = s.index(after: quoteIndex)
        var out = ""
        while i < s.endIndex {
            let c = s[i]
            if c == "\\" {
                let next = s.index(after: i)
                guard next < s.endIndex else { break }
                let esc = s[next]
                switch esc {
                case "n": out.append("\n")
                case "r": out.append("\r")
                case "t": out.append("\t")
                case "\\": out.append("\\")
                case "\"": out.append("\"")
                case "'": out.append("'")
                case "`": out.append("`")
                case "$": out.append("$")
                default: out.append(esc)
                }
                i = s.index(after: next)
                continue
            }
            if c == quote { return (out, s.index(after: i)) }
            out.append(c)
            i = s.index(after: i)
        }
        // Truncated command: return what we parsed so far.
        return out.isEmpty ? nil : (out, s.endIndex)
    }

    private static func extractAllStringProps(in text: String, rx: NSRegularExpression) -> [String] {
        var out = [String]()
        var searchStart = text.startIndex
        while searchStart < text.endIndex {
            let nsRange = NSRange(searchStart..<text.endIndex, in: text)
            guard let m = rx.firstMatch(in: text, range: nsRange),
                  let qRange = Range(m.range(at: 1), in: text),
                  let parsed = readJSString(text, from: qRange.lowerBound) else { break }
            out.append(parsed.value)
            searchStart = parsed.end
        }
        return out
    }

    private static func extractMappedArrayCommands(in text: String) -> [String] {
        guard let m = rxMappedArr.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let r = Range(m.range(at: 1), in: text) else { return [] }
        let slice = String(text[r])
        var out = [String]()
        var idx = slice.startIndex
        while idx < slice.endIndex {
            if slice[idx] == "\"" || slice[idx] == "'" || slice[idx] == "`",
               let parsed = readJSString(slice, from: idx) {
                out.append(parsed.value); idx = parsed.end
            } else { idx = slice.index(after: idx) }
        }
        return out
    }

    private static func extractBindings(in text: String) -> [String: String] {
        var map = [String: String]()
        for rx in rxBindings {
            for m in rx.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                guard let r1 = Range(m.range(at: 1), in: text), let r2 = Range(m.range(at: 2), in: text) else { continue }
                map[String(text[r1])] = String(text[r2])
            }
        }
        return map
    }

    private static func extractWorkdir(in text: String, bindings: [String: String]) -> String? {
        guard text.contains("workdir") else { return nil }
        if let literal = extractAllStringProps(in: text, rx: rxWorkdirProp).first, !literal.isEmpty {
            return shortPath(literal)
        }
        if let m = rxWorkdirVar.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) {
            let key: String? = (m.range(at: 1).location != NSNotFound ? Range(m.range(at: 1), in: text) : Range(m.range(at: 2), in: text)).map { String(text[$0]) }
            if let key, let resolved = bindings[key], !resolved.isEmpty { return shortPath(resolved) }
        }
        return nil
    }

    private static func shortPath(_ path: String) -> String {
        let parts = path.split(separator: "/")
        return parts.count <= 2 ? path : parts.suffix(2).joined(separator: "/")
    }

    private static func cleanTemplateHelpers(_ shell: String, bindings: [String: String]) -> String {
        guard shell.contains("load(") else { return shell }
        var out = shell
        let matches = rxLoadHelper.matches(in: out, range: NSRange(out.startIndex..., in: out)).reversed()
        for m in matches {
            guard let full = Range(m.range, in: out), let keyR = Range(m.range(at: 1), in: out) else { continue }
            let key = String(out[keyR])
            out.replaceSubrange(full, with: bindings[key] ?? "$\(key)")
        }
        return out
    }
}

struct ActivityStep: Identifiable {
    let id: Int
    let event: Event
    let results: [Event]
    let parsedCommand: ToolCommand.Parsed?
    let output: String
    let exitCode: Int?
    let durationMs: Int?
    let status: String?
    var failed: Bool { status == "失败" || (exitCode.map { $0 != 0 } ?? false) }

    init(id: Int, event: Event, results: [Event] = []) {
        self.id = id; self.event = event; self.results = results
        self.parsedCommand = (event.command.flatMap { $0.isEmpty ? nil : ToolCommand.parse($0, fallbackSubject: event.subject) })
        let out: String
        if !results.isEmpty { out = results.count == 1 ? results[0].text : results.map(\.text).joined(separator: "\n") }
        else if let cmd = event.command, event.text.hasPrefix(cmd + "\n") { out = String(event.text.dropFirst(cmd.count + 1)) }
        else if event.text == event.toolName || event.text == event.command || event.text == event.subject { out = "" }
        else { out = event.text }
        self.output = out

        let code: Int?
        let tail = String(out.suffix(500))
        if (tail.contains("exit") || tail.contains("Exit")),
           let match = Self.rxExitCode.matches(in: tail, range: NSRange(tail.startIndex..., in: tail)).last {
            var found: Int?
            for g in 1...3 where match.range(at: g).location != NSNotFound {
                if let r = Range(match.range(at: g), in: tail), let n = Int(tail[r]) { found = n; break }
            }
            code = found
        } else { code = nil }
        self.exitCode = code

        if let start = event.at, let end = results.last?.at, end >= start {
            self.durationMs = Int(end - start)
        } else {
            let head = String(out.prefix(240))
            if head.contains("Wall time"),
               let m = Self.rxWallTime.firstMatch(in: head, range: NSRange(head.startIndex..., in: head)),
               let r = Range(m.range(at: 1), in: head), let sec = Double(head[r]) {
                self.durationMs = Int(round(sec * 1000))
            } else { self.durationMs = nil }
        }

        let state = results.last?.toolStatus ?? event.toolStatus
        if ["failed", "error", "declined"].contains(state ?? "") || (code != nil && code != 0) { self.status = "失败" }
        else if ["completed", "success", "succeeded"].contains(state ?? "") { self.status = "成功" }
        else if state == "inProgress" { self.status = "进行中" }
        else if !results.isEmpty { self.status = "成功" }
        else { self.status = nil }
    }

    static func group(_ block: ActivityBlock) -> [Self] {
        block.steps
    }

    static func group(events: [Event], startId: Int) -> [Self] {
        var raw = [(id: Int, event: Event, results: [Event])](), calls = [String: Int]()
        raw.reserveCapacity(events.count)
        for (offset, event) in events.enumerated() {
            if event.activityType == "result", let call = event.callID, let index = calls[call] {
                raw[index].results.append(event)
            } else {
                if event.kind == "tool", event.activityType != "result", let call = event.callID { calls[call] = raw.count }
                raw.append((startId + offset, event, []))
            }
        }
        return raw.map { Self(id: $0.id, event: $0.event, results: $0.results) }
    }

    /// Clean command for display in the expanded step box (never contains `tools.exec_command` / `@exec`).
    var cleanCommand: String? {
        guard let p = parsedCommand else { return nil }
        return p.shell.isEmpty ? nil : p.shell
    }

    var workdir: String? { parsedCommand?.workdir }

    var isWaitStep: Bool {
        if let name = event.toolName?.lowercased(), name == "wait" || name == "sleep" { return true }
        if case .wait = parsedCommand?.kind { return true }
        return false
    }

    var isDefaultExec: Bool {
        guard event.kind == "tool", event.activityType == nil else { return false }
        let n = (event.toolName ?? "").lowercased()
        return ["exec", "bash", "shell", "commandexecution", "exec_command", "run_command"].contains(n) && !isWaitStep
    }

    var isTodoStep: Bool {
        let n = (event.toolName ?? "").lowercased()
        return n.contains("todo") || n.contains("plan")
    }

    var isEditStep: Bool {
        guard !isTodoStep else { return false }
        if event.activityType == "diff" || event.diff != nil || parsedCommand?.isFileWrite == true { return true }
        let n = (event.toolName ?? "").lowercased()
        return n.contains("edit") || n.contains("write") || n.contains("patch")
    }

    var diffText: String? {
        if let d = event.diff, !d.isEmpty { return d }
        if event.activityType == "diff", !event.text.isEmpty { return event.text }
        return nil
    }

    var addedLines: Int? {
        if let a = event.added { return a }
        guard let d = diffText else { return nil }
        return d.split(separator: "\n").filter { $0.hasPrefix("+") && !$0.hasPrefix("+++") }.count
    }

    var removedLines: Int? {
        if let r = event.removed { return r }
        guard let d = diffText else { return nil }
        return d.split(separator: "\n").filter { $0.hasPrefix("-") && !$0.hasPrefix("---") }.count
    }

    /// Every timeline row carries a concise Chinese type pill for vertical alignment (Items 3 & 4).
    var typeTag: String {
        if isTodoStep { return "待办" }
        if isWaitStep { return "等待" }
        if event.activityType == "diff" { return "编辑" }
        if event.activityType == "goal" { return "目标" }
        if event.kind == "summary" { return "思考" }
        let n = (event.toolName ?? "").lowercased()
        if n.contains("question") || n.contains("user_input") { return "提问" }
        if n.contains("read") || n == "view" { return "读取" }
        if isEditStep { return "编辑" }
        if n.contains("grep") || n.contains("glob") || n == "search" || n.contains("find") || n == "ls" || n.contains("list") { return "搜索" }
        if n.contains("web") || n.contains("fetch") || n.contains("browser") { return "网页" }
        if n.contains("agent") || n == "task" { return "子代理" }
        if n.contains("skill") { return "技能" }
        if n.contains("job") { return "任务" }
        if isDefaultExec || event.kind == "tool" { return "命令" }
        return "步骤"
    }

    var symbol: String {
        if isTodoStep { return "checklist" }
        if isWaitStep { return "clock" }
        if event.activityType == "diff" { return "doc.badge.plus" }
        if event.activityType == "goal" { return "target" }
        let name = (event.toolName ?? "").lowercased()
        if name.contains("question") || name.contains("user_input") { return "questionmark.bubble" }
        if name.contains("read") || name == "view" { return "doc.text" }
        if isEditStep { return "pencil" }
        if name.contains("grep") || name.contains("glob") || name == "search" || name.contains("find") { return "magnifyingglass" }
        if name.contains("web") || name.contains("fetch") || name.contains("browser") { return "globe" }
        if name.contains("list") || name.contains("directory") || name == "ls" { return "folder" }
        if name.contains("agent") || name == "task" { return "person.2" }
        if name.contains("skill") { return "sparkles" }
        if event.kind == "tool" { return "terminal" }
        return event.kind == "summary" ? "text.alignleft" : "text.bubble"
    }

    /// One-line concrete summary of a run of steps (no vague "其他 N 步", todo separated from edit).
    static func summary(_ steps: [ActivityStep]) -> String {
        let context: Set<String> = ["instructions", "environment", "clock", "goal"]
        if !steps.isEmpty, steps.allSatisfy({ $0.event.isContextWrapper || context.contains($0.event.activityType ?? "") }) {
            var seen = [String]()
            for step in steps where !seen.contains(step.event.activityLabel) { seen.append(step.event.activityLabel) }
            return seen.joined(separator: " · ")
        }
        var commands = 0, reads = 0, edits = 0, searches = 0, web = 0, thoughts = 0, waits = 0, questions = 0, agents = 0, todos = 0
        for step in steps {
            if step.isTodoStep { todos += 1; continue }
            if step.isWaitStep { waits += 1; continue }
            switch step.symbol {
            case "terminal": commands += 1
            case "doc.text": reads += 1
            case "pencil", "doc.badge.plus": edits += 1
            case "magnifyingglass", "folder": searches += 1
            case "globe": web += 1
            case "text.alignleft": thoughts += 1
            case "questionmark.bubble": questions += 1
            case "person.2": agents += 1
            case "checklist", "sparkles": todos += 1
            default: commands += 1
            }
        }
        var parts = [String]()
        if commands > 0 { parts.append("运行 \(commands) 条命令") }
        if edits > 0 { parts.append("编辑 \(edits) 个文件") }
        if reads > 0 { parts.append("读取 \(reads) 个文件") }
        if searches > 0 { parts.append("搜索 \(searches) 次") }
        if web > 0 { parts.append("访问网页 \(web) 次") }
        if agents > 0 { parts.append("子代理 \(agents) 次") }
        if questions > 0 { parts.append("向用户提问") }
        if waits > 0 && parts.count < 3 { parts.append("等待 \(waits) 次") }
        if todos > 0 && parts.count < 3 { parts.append("更新待办") }
        if thoughts > 0 && parts.isEmpty { parts.append(thoughts == 1 ? "思考" : "思考 \(thoughts) 次") }
        let failedCount = steps.filter(\.failed).count
        if failedCount > 0 { parts.append("\(failedCount) 条失败") }
        if parts.isEmpty, let only = steps.first { return String(only.title.prefix(60)) }
        return parts.prefix(4).joined(separator: " · ")
    }

    /// Legacy name accessor kept for callers; timeline uses `typeTag` now.
    var name: String? {
        guard event.kind == "tool", event.activityType == nil, let tool = event.toolName, !tool.isEmpty else { return nil }
        return tool
    }

    private static func firstLine(_ text: String) -> String? {
        text.prefix(600).split(whereSeparator: \.isNewline).lazy
            .map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
    }

    /// True when `title` is a literal shell command or file path (renders in monospace).
    var isMonospaceTitle: Bool {
        if isTodoStep || event.kind == "summary" || isWaitStep { return false }
        if let summary = event.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
           !summary.isEmpty, !summary.contains("@exec"), !summary.contains("tools.") { return false }
        if let parsed = parsedCommand { return parsed.isMonospaceTitle }
        if event.subject != nil && event.kind == "tool" { return true }
        return false
    }

    var title: String {
        let lowerTool = (event.toolName ?? "").lowercased()
        if lowerTool.contains("request_user_input") || lowerTool == "ask_user_question" { return "向用户提问" }
        if isTodoStep {
            if let s = event.summary, !s.isEmpty { return s }
            return "更新待办"
        }
        // Prefer model-authored description when clean.
        if let summary = event.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
           !summary.isEmpty, !summary.contains("@exec"), !summary.contains("tools."),
           let line = Self.firstLine(summary) {
            return line
        }
        // Unwrapped command (heredoc title, wait label, or first meaningful shell line).
        if let parsed = parsedCommand, !parsed.title.isEmpty { return parsed.title }
        if isWaitStep {
            if let ms = durationMs, ms >= 1000 { return ActivityBlock.formatDuration(ms) }
            return "终端输出"
        }
        if let subj = event.subject, !subj.contains("@exec"), !subj.contains("tools."), let line = Self.firstLine(subj) {
            // Show concise filename for file read/edit paths (full path stays in detail/tooltip).
            if (isEditStep || typeTag == "读取"), line.hasPrefix("/") {
                return line.split(separator: "/").last.map(String.init) ?? line
            }
            return line
        }
        if let tool = event.toolName, event.text == tool { return tool }
        let line = Self.firstLine(event.text) ?? event.activityLabel
        return event.kind == "summary" ? Self.chineseReasoningTitle(line) : line
    }

    /// Translates common English reasoning phase headings ("Checking watcher process") into Chinese (Item 4).
    static func chineseReasoningTitle(_ raw: String) -> String {
        let clean = unmarked(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        // Already contains Chinese: keep directly.
        if clean.unicodeScalars.contains(where: { (0x4E00...0x9FFF).contains($0.value) }) { return clean }
        let prefixes: [(String, String)] = [
            ("Analyzing ", "分析 "), ("Checking ", "检查 "), ("Comparing ", "对比 "), ("Confirming ", "确认 "),
            ("Creating ", "创建 "), ("Debugging ", "调试 "), ("Deploying ", "部署 "), ("Designing ", "设计 "),
            ("Discovering ", "梳理 "), ("Editing ", "编辑 "), ("Evaluating ", "评估 "), ("Executing ", "执行 "),
            ("Exploring ", "探索 "), ("Finding ", "查找 "), ("Fixing ", "修复 "), ("Implementing ", "实现 "),
            ("Inspecting ", "查看 "), ("Installing ", "安装 "), ("Investigating ", "排查 "), ("Listing ", "列出 "),
            ("Loading ", "加载 "), ("Measuring ", "测量 "), ("Modifying ", "修改 "), ("Monitoring ", "监控 "),
            ("Optimizing ", "优化 "), ("Planning ", "规划 "), ("Preparing ", "准备 "), ("Profiling ", "性能分析 "),
            ("Reading ", "读取 "), ("Refactoring ", "重构 "), ("Removing ", "移除 "), ("Reviewing ", "审查 "),
            ("Running ", "运行 "), ("Searching ", "搜索 "), ("Setting up ", "配置 "), ("Summarizing ", "总结 "),
            ("Testing ", "测试 "), ("Updating ", "更新 "), ("Validating ", "校验 "), ("Verifying ", "验证 "),
            ("Waiting ", "等待 "), ("Writing ", "编写 "), ("Appending ", "追加 "), ("Cleaning ", "清理 "),
            ("Collecting ", "收集 "), ("Diagnosing ", "诊断 "), ("Drafting ", "起草 "), ("Formatting ", "格式化 "),
            ("Generating ", "生成 "), ("Handling ", "处理 "), ("Integrating ", "集成 "), ("Merging ", "合并 "),
            ("Parsing ", "解析 "), ("Polishing ", "打磨 "), ("Rebuilding ", "重新构建 "), ("Refining ", "细化 "),
            ("Resolving ", "解决 "), ("Restoring ", "恢复 "), ("Switching ", "切换 "), ("Tracking ", "跟踪 "),
        ]
        for (en, zh) in prefixes where clean.lowercased().hasPrefix(en.lowercased()) {
            let rest = String(clean.dropFirst(en.count))
            return zh + translateCommonTerms(rest)
        }
        return clean
    }

    private static func translateCommonTerms(_ text: String) -> String {
        let terms: [(String, String)] = [
            ("Task Preparation", "任务准备"), ("Clean Execution", "执行结果"), ("watcher process", "监控进程"),
            ("main update", "主更新"), ("environment metadata", "环境元数据"), ("results supplement", "结果补充"),
            ("Log Snippets", "日志片段"), ("Critical Deployments", "关键部署"), ("benchmark suite", "基准测试集"),
            ("table layout", "表格布局"), ("test results", "测试结果"), ("code changes", "代码修改"),
            ("build errors", "编译错误"), ("error logs", "错误日志"), ("git status", "Git 状态"),
        ]
        var out = text
        for (en, zh) in terms {
            out = out.replacingOccurrences(of: en, with: zh, options: .caseInsensitive)
        }
        return out
    }

    /// A paragraph without a leading "#" heading marker (bold stays, it renders).
    static func headingless(_ text: String) -> String {
        text.hasPrefix("#") ? String(text.drop { $0 == "#" }).trimmingCharacters(in: .whitespaces) : text
    }
    static func unmarked(_ line: String) -> String {
        var text = line
        for mark in ["**", "__"] where text.hasPrefix(mark) && text.hasSuffix(mark) && text.count > 2 * mark.count {
            text = String(text.dropFirst(mark.count).dropLast(mark.count))
        }
        if text.hasPrefix("#") { text = String(text.drop { $0 == "#" }).trimmingCharacters(in: .whitespaces) }
        return text.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
    }
    private static let rxExitCode = try! NSRegularExpression(pattern: #"(?:\[exit code:\s*(-?\d+)\]|(?:Exit code|exit code|exited with code):\s*(-?\d+)|"exit_code"\s*:\s*(-?\d+))"#)
    private static let rxWallTime = try! NSRegularExpression(pattern: #"Wall time:?\s*(\d+(?:\.\d+)?)\s*seconds?"#)

    /// Consistent duration rule (Items 4 & 8): show per-row duration ONLY when > 5 seconds, always in Chinese.
    var shortDuration: String? {
        guard let ms = durationMs, ms >= 5000 else { return nil }
        return Self.compactDuration(ms)
    }

    static func compactDuration(_ ms: Int) -> String {
        ActivityBlock.formatDuration(ms)
    }

    /// Live status for a running turn: what step is currently active, total step count, and start time.
    struct LiveState {
        let label: String
        let stepCount: Int
        let startedAt: Double?
    }

    static func liveStatus(events: [Event], start: Int) -> LiveState {
        // Slice events after the newest user message.
        let tailStart = events.lastIndex(where: { $0.kind == "user" && !$0.isContextWrapper && $0.backgroundNotice == nil })
            .map { $0 + 1 } ?? 0
        let tail = Array(events[tailStart...])
        let blocks = ActivityBlock.timeline(tail, start: start + tailStart)
        let allSteps = blocks.filter { $0.isProcess && !$0.isContextOnly }.flatMap { ActivityStep.group($0) }
        let startedAt = tail.compactMap(\.at).filter { $0 > 0 }.min()
        if let active = allSteps.last(where: { $0.status == "进行中" }) ?? allSteps.last {
            let short = String(active.title.prefix(36))
            let verb: String
            if active.event.kind == "summary" {
                verb = "执行中 · \(short)"
            } else if active.isWaitStep || active.title.hasPrefix("等待") || active.title.hasPrefix("写入") || active.title.hasPrefix("运行") {
                verb = "正在\(short)"
            } else {
                verb = "正在运行 \(short)"
            }
            return LiveState(label: verb, stepCount: allSteps.count, startedAt: startedAt)
        }
        return LiveState(label: "执行中", stepCount: 0, startedAt: startedAt)
    }
}

/// Consecutive identical-target tool steps merged into one timeline row (e.g. "编辑 index.html ×2 · +34 −6", Item 4).
struct MergedStep: Identifiable {
    let steps: [ActivityStep]
    var id: Int { steps[0].id }
    var primary: ActivityStep { steps[0] }
    var count: Int { steps.count }
    var typeTag: String { primary.typeTag }
    var title: String { primary.title }
    var isMonospaceTitle: Bool { primary.isMonospaceTitle }
    var isEdit: Bool { primary.isEditStep }
    var isTodo: Bool { primary.isTodoStep }
    var failed: Bool { steps.contains(where: \.failed) }
    var exitCode: Int? { steps.last(where: { ($0.exitCode ?? 0) != 0 })?.exitCode ?? primary.exitCode }
    var status: String? {
        if failed { return "失败" }
        if steps.contains(where: { $0.status == "进行中" }) { return "进行中" }
        return steps.last?.status
    }
    var addedLines: Int? {
        let vals = steps.compactMap(\.addedLines)
        return vals.isEmpty ? nil : vals.reduce(0, +)
    }
    var removedLines: Int? {
        let vals = steps.compactMap(\.removedLines)
        return vals.isEmpty ? nil : vals.reduce(0, +)
    }
    var durationMs: Int? {
        let vals = steps.compactMap(\.durationMs)
        return vals.isEmpty ? nil : vals.reduce(0, +)
    }
    var shortDuration: String? {
        guard let ms = durationMs, ms >= 5000 else { return nil }
        return ActivityBlock.formatDuration(ms)
    }

    static func merge(_ raw: [ActivityStep]) -> [MergedStep] {
        var out = [MergedStep]()
        for step in raw {
            let mergeable = ["编辑", "读取", "等待", "待办", "搜索"].contains(step.typeTag)
            if mergeable, let last = out.last, last.typeTag == step.typeTag,
               (step.typeTag == "等待" || step.typeTag == "待办" || last.title == step.title) {
                out[out.count - 1] = MergedStep(steps: last.steps + [step])
            } else {
                out.append(MergedStep(steps: [step]))
            }
        }
        return out
    }
}

/// Timeline grouped by reasoning ("思考") phases, with child operations indented underneath (Item 4).
struct ActivityPhase: Identifiable {
    let id: Int
    let heading: ActivityStep?
    let items: [MergedStep]

    static func group(_ steps: [ActivityStep]) -> [ActivityPhase] {
        var phases = [ActivityPhase]()
        var currentHeading: ActivityStep? = nil
        var bucket = [ActivityStep]()
        func flush() {
            if currentHeading != nil || !bucket.isEmpty {
                let id = currentHeading?.id ?? bucket[0].id
                phases.append(ActivityPhase(id: id, heading: currentHeading, items: MergedStep.merge(bucket)))
                bucket.removeAll()
            }
        }
        for step in steps {
            if step.event.kind == "summary" {
                flush()
                currentHeading = step
            } else {
                bucket.append(step)
            }
        }
        flush()
        return phases
    }
}

// MARK: - Markdown

/// A small CommonMark-style block parser for chat replies: headings, paragraphs,
/// nested ordered/unordered/task lists, block quotes, fenced code, tables and rules.
/// Inline syntax is delegated to Foundation's markdown parser.
enum Markdown {
    struct CodeComment: Equatable, Hashable, Identifiable {
        let title: String
        let body: String
        let file: String
        let start: Int
        let end: Int
        let priority: Int?
        var id: String { "\(file):\(start)-\(end):\(title)" }

        var severity: String? {
            if let p = priority, (0...3).contains(p) { return "P\(p)" }
            let trimmed = title.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("[P"), trimmed.count >= 4,
               let digit = trimmed.dropFirst(2).first, ("0"..."3").contains(digit),
               trimmed.dropFirst(3).first == "]" {
                return "P\(digit)"
            }
            return nil
        }

        var cleanTitle: String {
            let trimmed = title.trimmingCharacters(in: .whitespaces)
            if let sev = severity, trimmed.hasPrefix("[\(sev)]") {
                return trimmed.dropFirst(sev.count + 2).trimmingCharacters(in: .whitespaces)
            }
            return trimmed
        }

        var shortLocation: String {
            let parts = file.split(separator: "/")
            let tail = parts.count > 3 ? "…/" + parts.suffix(3).joined(separator: "/") : file
            if start > 0 {
                return end > start ? "\(tail):\(start)-\(end)" : "\(tail):\(start)"
            }
            return tail
        }
    }
    indirect enum Block: Hashable {
        case heading(Int, String)
        case paragraph(String)
        case code(String, String)
        case quote([Block])
        case list(ordered: Bool, start: Int, items: [Item])
        case table(header: [String], alignments: [Int], rows: [[String]])
        case rule
        case image(alt: String, source: String)
        case codeComments([CodeComment])
        case visualize(title: String, path: String, mode: String)
    }
    struct Item: Hashable { let checked: Bool?; let blocks: [Block] }

    private final class Box { let blocks: [Block]; init(_ b: [Block]) { blocks = b } }
    private static let cache: NSCache<NSString, Box> = { let c = NSCache<NSString, Box>(); c.countLimit = 600; return c }()

    static func blocks(_ text: String) -> [Block] {
        let key = text as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let parsed = parse(text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n"))
        cache.setObject(Box(parsed), forKey: key)
        return parsed
    }

    // MARK: line helpers
    private static func indent(_ line: String) -> Int {
        var n = 0
        for c in line { if c == " " { n += 1 } else if c == "\t" { n += 4 } else { break } }
        return n
    }
    private static func blank(_ line: String) -> Bool { line.allSatisfy { $0 == " " || $0 == "\t" } }
    private static func dropIndent(_ line: String, _ count: Int) -> String {
        var removed = 0, index = line.startIndex
        while index < line.endIndex, removed < count, line[index] == " " || line[index] == "\t" {
            removed += line[index] == "\t" ? 4 : 1; index = line.index(after: index)
        }
        return String(line[index...])
    }
    private static func fence(_ line: String) -> (Character, Int, String)? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard let c = t.first, c == "`" || c == "~" else { return nil }
        let run = t.prefix { $0 == c }.count
        guard run >= 3 else { return nil }
        let info = t.dropFirst(run).trimmingCharacters(in: .whitespaces)
        if c == "`" && info.contains("`") { return nil }
        return (c, run, info.split(separator: " ").first.map(String.init) ?? "")
    }
    private static func heading(_ line: String) -> (Int, String)? {
        let t = dropIndent(line, 3)
        let hashes = t.prefix { $0 == "#" }.count
        guard (1...6).contains(hashes) else { return nil }
        let rest = t.dropFirst(hashes)
        guard rest.isEmpty || rest.first == " " || rest.first == "\t" else { return nil }
        var title = rest.trimmingCharacters(in: .whitespaces)
        while title.hasSuffix("#") { title.removeLast() }
        return (hashes, title.trimmingCharacters(in: .whitespaces))
    }
    private static func isRule(_ line: String) -> Bool {
        let t = line.filter { $0 != " " && $0 != "\t" }
        guard t.count >= 3, let c = t.first, "-*_".contains(c) else { return false }
        return t.allSatisfy { $0 == c } && indent(line) < 4
    }
    /// (indent, marker width including trailing space, ordered, number, content)
    private static func listMarker(_ line: String) -> (Int, Int, Bool, Int, String)? {
        let lead = indent(line)
        let t = dropIndent(line, lead)
        if let c = t.first, "-*+".contains(c) {
            let rest = t.dropFirst()
            if rest.isEmpty { return (lead, 2, false, 0, "") }
            guard rest.first == " " || rest.first == "\t" else { return nil }
            let content = String(rest.drop { $0 == " " || $0 == "\t" })
            return (lead, 1 + max(1, min(4, rest.prefix { $0 == " " }.count)), false, 0, content)
        }
        let digits = t.prefix { $0.isASCII && $0.isNumber }
        guard (1...9).contains(digits.count) else { return nil }
        let after = t.dropFirst(digits.count)
        guard let d = after.first, d == "." || d == ")" else { return nil }
        let rest = after.dropFirst()
        guard rest.isEmpty || rest.first == " " || rest.first == "\t" else { return nil }
        let content = String(rest.drop { $0 == " " || $0 == "\t" })
        return (lead, digits.count + 1 + max(1, min(4, rest.prefix { $0 == " " }.count)), true, Int(digits) ?? 1, content)
    }
    private static func cells(_ line: String) -> [String] {
        var value = line.trimmingCharacters(in: .whitespaces)
        if value.hasPrefix("|") { value.removeFirst() }
        if value.hasSuffix("|") && !value.hasSuffix("\\|") { value.removeLast() }
        var result = [String](), current = "", escaped = false, code = false
        for c in value {
            if escaped { current.append(c); escaped = false; continue }
            if c == "\\" { escaped = true; current.append(c); continue }
            if c == "`" { code.toggle() }
            if c == "|" && !code { result.append(current); current = ""; continue }
            current.append(c)
        }
        result.append(current)
        return result.map { $0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "\\|", with: "|") }
    }
    private static func separator(_ line: String) -> [Int]? {
        guard line.contains("-") else { return nil }
        let parts = cells(line)
        guard !parts.isEmpty, parts.allSatisfy({ $0.range(of: "^:?-{1,}:?$", options: .regularExpression) != nil }) else { return nil }
        return parts.map { $0.hasPrefix(":") && $0.hasSuffix(":") ? 1 : $0.hasSuffix(":") ? 2 : 0 }
    }
    private static func startsBlock(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        return fence(line) != nil || heading(line) != nil || dropIndent(line, 3).hasPrefix(">")
            || listMarker(line) != nil || isRule(line) || t.hasPrefix("::code-comment{")
            || t.hasPrefix("\u{E200}visualize\u{E202}")
    }

    /// Parses a Codex interactive HTML visualization directive `\u{E200}visualize\u{E202}{"path":...,"title":...,"mode":...}\u{E201}`.
    static func parseVisualize(_ line: String) -> (title: String, path: String, mode: String)? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("\u{E200}visualize\u{E202}"), t.hasSuffix("\u{E201}") else { return nil }
        let jsonStr = String(t.dropFirst("\u{E200}visualize\u{E202}".count).dropLast())
        guard let data = jsonStr.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let path = obj["path"] as? String, !path.isEmpty else { return nil }
        let title = (obj["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let mode = (obj["mode"] as? String) ?? "standard"
        return (title?.isEmpty == false ? title! : URL(fileURLWithPath: path).lastPathComponent, path, mode)
    }

    /// Parses a Codex review directive `::code-comment{title="..." body="..." file="..." start=152 end=155 priority=0}`.
    static func parseCodeComment(_ line: String) -> CodeComment? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("::code-comment{"), trimmed.hasSuffix("}") else { return nil }
        let inner = trimmed.dropFirst("::code-comment{".count).dropLast()
        var fields = [String: String]()
        var idx = inner.startIndex
        while idx < inner.endIndex {
            while idx < inner.endIndex && inner[idx].isWhitespace { idx = inner.index(after: idx) }
            guard idx < inner.endIndex else { break }
            let keyStart = idx
            while idx < inner.endIndex && inner[idx] != "=" && !inner[idx].isWhitespace { idx = inner.index(after: idx) }
            let key = String(inner[keyStart..<idx])
            while idx < inner.endIndex && inner[idx].isWhitespace { idx = inner.index(after: idx) }
            guard idx < inner.endIndex, inner[idx] == "=" else { break }
            idx = inner.index(after: idx)
            while idx < inner.endIndex && inner[idx].isWhitespace { idx = inner.index(after: idx) }
            guard idx < inner.endIndex else { break }
            let value: String
            if inner[idx] == "\"" || inner[idx] == "'" {
                let quote = inner[idx]
                idx = inner.index(after: idx)
                var buf = ""
                while idx < inner.endIndex && inner[idx] != quote {
                    if inner[idx] == "\\", inner.index(after: idx) < inner.endIndex {
                        idx = inner.index(after: idx)
                        switch inner[idx] {
                        case "n": buf.append("\n")
                        case "t": buf.append("\t")
                        default: buf.append(inner[idx])
                        }
                    } else {
                        buf.append(inner[idx])
                    }
                    idx = inner.index(after: idx)
                }
                if idx < inner.endIndex { idx = inner.index(after: idx) }
                value = buf
            } else {
                let valStart = idx
                while idx < inner.endIndex && !inner[idx].isWhitespace { idx = inner.index(after: idx) }
                value = String(inner[valStart..<idx])
            }
            if !key.isEmpty { fields[key] = value }
        }
        guard let title = fields["title"], !title.isEmpty, let file = fields["file"], !file.isEmpty else { return nil }
        let start = Int(fields["start"] ?? "") ?? 0
        let end = Int(fields["end"] ?? "") ?? start
        let priority = fields["priority"].flatMap(Int.init)
        return CodeComment(title: title, body: fields["body"] ?? "", file: file, start: start, end: max(start, end), priority: priority)
    }

    private static let rxImageToken = try! NSRegularExpression(pattern: #"!\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+)(?:\s+"[^"]*")?)\)"#)

    /// A line made only of `![alt](source)` tokens (supports `<path with spaces>`), e.g. screenshots.
    static func imagesOnly(_ line: String) -> [Block]? {
        guard line.contains("![") else { return nil }
        let ns = line as NSString
        let matches = rxImageToken.matches(in: line, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return nil }
        let rest = rxImageToken.stringByReplacingMatches(in: line, range: NSRange(location: 0, length: ns.length), withTemplate: "")
        guard rest.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        return matches.map { m in
            let alt = ns.substring(with: m.range(at: 1))
            let srcRange = m.range(at: 2).location != NSNotFound ? m.range(at: 2) : m.range(at: 3)
            return .image(alt: alt, source: ns.substring(with: srcRange))
        }
    }

    static func parse(_ lines: [String]) -> [Block] {
        var out = [Block](), i = 0
        while i < lines.count {
            let line = lines[i]
            if blank(line) { i += 1; continue }
            if let (char, run, info) = fence(line) {
                let base = indent(line)
                var body = [String](); i += 1
                while i < lines.count {
                    if let close = fence(lines[i]), close.0 == char, close.1 >= run, close.2.isEmpty { i += 1; break }
                    body.append(dropIndent(lines[i], base)); i += 1
                }
                out.append(.code(info, body.joined(separator: "\n"))); continue
            }
            if let (level, title) = heading(line) { out.append(.heading(level, title)); i += 1; continue }
            if isRule(line) { out.append(.rule); i += 1; continue }
            if dropIndent(line, 3).hasPrefix(">") {
                var inner = [String]()
                while i < lines.count, !blank(lines[i]) {
                    let t = dropIndent(lines[i], 3)
                    if t.hasPrefix(">") {
                        var rest = t.dropFirst()
                        if rest.first == " " { rest = rest.dropFirst() }
                        inner.append(String(rest))
                    } else if !startsBlock(lines[i]) { inner.append(lines[i]) } else { break }
                    i += 1
                }
                out.append(.quote(parse(inner))); continue
            }
            if let first = listMarker(line) {
                var items = [Item]()
                while i < lines.count, let marker = listMarker(lines[i]), marker.0 <= first.0 + 1, marker.2 == first.2 {
                    let contentIndent = marker.0 + marker.1
                    var body = [marker.4]; i += 1
                    while i < lines.count {
                        let next = lines[i]
                        if blank(next) {
                            // A blank line continues the item only if indented content follows.
                            var j = i + 1
                            while j < lines.count && blank(lines[j]) { j += 1 }
                            if j < lines.count && indent(lines[j]) >= contentIndent { body.append(""); i += 1; continue }
                            break
                        }
                        if indent(next) >= contentIndent { body.append(dropIndent(next, contentIndent)); i += 1; continue }
                        if let m = listMarker(next), m.0 > marker.0 { body.append(dropIndent(next, min(m.0, contentIndent))); i += 1; continue }
                        if startsBlock(next) { break }
                        body.append(next.trimmingCharacters(in: .whitespaces)); i += 1   // lazy continuation
                    }
                    var checked: Bool?
                    if let head = body.first, head.count >= 3 {
                        let box = head.prefix(3).lowercased()
                        if box == "[ ]" || box == "[x]" {
                            checked = box == "[x]"
                            body[0] = String(head.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                        }
                    }
                    items.append(Item(checked: checked, blocks: parse(body)))
                    // Skip blank lines between items of the same list.
                    var j = i
                    while j < lines.count && blank(lines[j]) { j += 1 }
                    if j > i, j < lines.count, let m = listMarker(lines[j]), m.0 <= first.0 + 1, m.2 == first.2 { i = j }
                }
                out.append(.list(ordered: first.2, start: first.3, items: items)); continue
            }
            if line.contains("|"), i + 1 < lines.count, let aligns = separator(lines[i + 1]) {
                let header = cells(line)
                if header.count == aligns.count || (header.count > 1 && abs(header.count - aligns.count) <= 1) {
                    let width = max(header.count, aligns.count)
                    func pad(_ row: [String]) -> [String] { Array((row + Array(repeating: "", count: max(0, width - row.count))).prefix(width)) }
                    var rows = [[String]](); i += 2
                    while i < lines.count, !blank(lines[i]), lines[i].contains("|") { rows.append(pad(cells(lines[i]))); i += 1 }
                    out.append(.table(header: pad(header), alignments: pad(aligns.map(String.init)).map { Int($0) ?? 0 }, rows: rows))
                    continue
                }
            }
            // A line that is only an image becomes an image block.
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            // Codex interactive HTML visualization directive (`\u{E200}visualize\u{E202}{...}\u{E201}`).
            if trimmed.hasPrefix("\u{E200}visualize\u{E202}"), let viz = Self.parseVisualize(trimmed) {
                out.append(.visualize(title: viz.title, path: viz.path, mode: viz.mode)); i += 1; continue
            }
            // Group consecutive Codex `::code-comment{...}` directives (even across blank lines) into one review card.
            if trimmed.hasPrefix("::code-comment{"), let firstComment = Self.parseCodeComment(trimmed) {
                var group = [firstComment]
                i += 1
                while i < lines.count {
                    var j = i
                    while j < lines.count && blank(lines[j]) { j += 1 }
                    if j < lines.count, let nextComment = Self.parseCodeComment(lines[j].trimmingCharacters(in: .whitespaces)) {
                        group.append(nextComment); i = j + 1
                    } else { break }
                }
                out.append(.codeComments(group)); continue
            }
            if trimmed.hasPrefix("!["), let images = Self.imagesOnly(trimmed) {
                out.append(contentsOf: images); i += 1; continue
            }
            var para = [trimmed]; i += 1
            while i < lines.count, !blank(lines[i]), !startsBlock(lines[i]) {
                if lines[i].contains("|"), i + 1 < lines.count, separator(lines[i + 1]) != nil { break }
                if lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("!["),
                   Self.imagesOnly(lines[i].trimmingCharacters(in: .whitespaces)) != nil { break }
                para.append(lines[i].trimmingCharacters(in: .whitespaces)); i += 1
            }
            out.append(.paragraph(para.joined(separator: "\n")))
        }
        return out
    }
}

/// Token classes for lightweight code highlighting. Regex-based and per language
/// family; good enough to make code in replies scannable, not a full parser.
enum CodeTokens {
    enum Kind { case keyword, string, comment, number, type }
    struct Token: Equatable { let range: Range<String.Index>; let kind: Kind }

    private static let families: [String: (keywords: Set<String>, line: String?, block: Bool, hash: Bool)] = {
        let c: Set<String> = ["if","else","for","while","do","switch","case","break","continue","return","default","const","static","struct","enum","class","public","private","protected","new","delete","true","false","null","nullptr","void","int","char","float","double","long","unsigned","auto","template","typename","namespace","using","try","catch","throw","import","package","interface","extends","implements","final","this","super","virtual","override","inline","sizeof"]
        let js: Set<String> = ["const","let","var","function","return","if","else","for","while","do","switch","case","break","continue","new","class","extends","import","export","from","default","async","await","try","catch","finally","throw","typeof","instanceof","in","of","true","false","null","undefined","this","yield","interface","type","enum","implements","public","private","readonly","as"]
        let py: Set<String> = ["def","class","return","if","elif","else","for","while","in","not","and","or","is","import","from","as","with","try","except","finally","raise","pass","break","continue","lambda","yield","async","await","True","False","None","self","global","nonlocal","assert","del"]
        let swift: Set<String> = ["let","var","func","struct","class","enum","protocol","extension","return","if","else","guard","for","while","in","switch","case","default","import","private","public","fileprivate","internal","static","true","false","nil","self","Self","try","await","async","throws","throw","some","any","init","where","inout","mutating","override","final","defer","do","catch","break","continue"]
        let go: Set<String> = ["func","package","import","return","if","else","for","range","switch","case","default","go","defer","chan","map","struct","interface","type","var","const","true","false","nil","break","continue","select"]
        let rust: Set<String> = ["fn","let","mut","pub","struct","enum","impl","trait","use","mod","return","if","else","match","for","while","loop","in","as","ref","self","Self","true","false","const","static","crate","super","where","async","await","move","unsafe","dyn"]
        let sh: Set<String> = ["if","then","else","elif","fi","for","in","do","done","while","case","esac","function","return","export","local","echo","cd","set","exit","sudo","source"]
        return ["c": (c, "//", true, false), "js": (js, "//", true, false), "py": (py, nil, false, true),
                "swift": (swift, "//", true, false), "go": (go, "//", true, false), "rust": (rust, "//", true, false),
                "sh": (sh, nil, false, true), "json": (["true","false","null"], nil, false, false)]
    }()
    static func family(_ language: String) -> String? {
        switch language.lowercased() {
        case "c","cpp","c++","cc","h","hpp","cuda","cu","java","kotlin","kt","cs","csharp","objc","scala": return "c"
        case "js","javascript","ts","typescript","tsx","jsx","mjs": return "js"
        case "py","python","python3": return "py"
        case "swift": return "swift"
        case "go","golang": return "go"
        case "rs","rust": return "rust"
        case "sh","bash","zsh","shell","console","fish": return "sh"
        case "json","jsonc": return "json"
        default: return nil
        }
    }

    static func tokens(_ code: String, language: String) -> [Token] {
        guard let name = family(language), let f = families[name], code.utf16.count < 60_000 else { return [] }
        var tokens = [Token]()
        let ns = code as NSString
        var claimed = IndexSet()
        func add(_ pattern: String, _ kind: Kind, options: NSRegularExpression.Options = []) {
            guard let re = try? NSRegularExpression(pattern: pattern, options: options) else { return }
            for m in re.matches(in: code, range: NSRange(location: 0, length: ns.length)) {
                let r = m.range
                guard r.length > 0, !claimed.intersects(integersIn: r.location..<(r.location + r.length)),
                      let range = Range(r, in: code) else { continue }
                claimed.insert(integersIn: r.location..<(r.location + r.length))
                tokens.append(Token(range: range, kind: kind))
            }
        }
        // Comments and strings first, so keywords inside them are left alone.
        if f.block { add(#"/\*[\s\S]*?\*/"#, .comment) }
        if let line = f.line { add(NSRegularExpression.escapedPattern(for: line) + #"[^\n]*"#, .comment) }
        if f.hash { add(#"(?m)(?<![\w$'"])#[^\n]*"#, .comment) }
        add(#""""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`"#, .string)
        add(#"\b(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b"#, .number)
        if !f.keywords.isEmpty {
            add(#"\b(?:"# + f.keywords.sorted { $0.count > $1.count }.map(NSRegularExpression.escapedPattern(for:)).joined(separator: "|") + #")\b"#, .keyword)
        }
        if name != "sh" && name != "json" { add(#"\b[A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*\b"#, .type) }
        return tokens.sorted { $0.range.lowerBound < $1.range.lowerBound }
    }
}

enum MessageSpan {
    /// Messages (user and replies, not tool steps or progress notes) between two positions.
    static func messages(_ events: [Event], start: Int, _ a: Int, _ b: Int) -> [Event] {
        let low = min(a, b), high = max(a, b)
        return events.enumerated().compactMap { offset, event in
            let index = start + offset
            guard index >= low, index <= high, ["user", "assistant"].contains(event.kind), !event.isActivity,
                  event.activityType != "commentary", event.backgroundNotice == nil else { return nil }
            return event
        }
    }
    /// Those messages as one Markdown document, speaker headings and rules between them.
    static func rangeMarkdown(_ events: [Event], start: Int, agent: String, _ a: Int, _ b: Int) -> String {
        messages(events, start: start, a, b).map { event in
            (event.kind == "user" ? "**你：**" : "**" + agent + "：**") + "\n\n" + (event.kind == "user" ? event.displayText : event.text)
        }.joined(separator: "\n\n---\n\n")
    }
}

enum PastedText {
    static func isCodeLike(_ text: String) -> Bool {
        // An argv dump ("['--model', 'x', '--tp', '8']") is code even on one line.
        if text.components(separatedBy: "'--").count > 3 || text.components(separatedBy: " --").count > 4 { return true }
        let rows = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        guard rows.count >= 2 || text.count > 160 else { return false }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if (trimmed.hasPrefix("{") && trimmed.hasSuffix("}")) || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")) { return true }
        let logLike = rows.filter { row in
            row.hasPrefix("[") || row.hasPrefix("$ ") || row.hasPrefix("--") || row.hasPrefix("+ ")
                || row.range(of: #"^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}"#, options: .regularExpression) != nil
                || row.range(of: #"\b(INFO|WARN|WARNING|ERROR|DEBUG|Traceback)\b"#, options: .regularExpression) != nil
                || row.range(of: #"'--[a-z][\w-]+'"#, options: .regularExpression) != nil
        }.count
        return Double(logLike) >= Double(rows.count) * 0.4
    }
}

enum ModelName {
    /// "claude-opus-5-5" → "Claude Opus 5.5", "gpt-6.2-astra" → "GPT-6.2 Astra"; unknown shapes pass through.
    static func pretty(_ raw: String) -> String {
        let name = raw.split(separator: "/").last.map(String.init) ?? raw
        if name.lowercased().hasPrefix("gpt-") {
            let parts = name.split(separator: "-").map(String.init)
            guard parts.count >= 2 else { return name.uppercased() }
            return "GPT-" + parts[1] + parts.dropFirst(2).map { " " + $0.prefix(1).uppercased() + $0.dropFirst() }.joined()
        }
        if name.lowercased().hasPrefix("claude-") {
            let parts = name.split(separator: "-").map(String.init).dropFirst()
            let words = parts.filter { Int($0) == nil }.map { $0.prefix(1).uppercased() + $0.dropFirst() }
            let numbers = parts.filter { Int($0) != nil && $0.count <= 2 }
            return (["Claude"] + words).joined(separator: " ") + (numbers.isEmpty ? "" : " " + numbers.joined(separator: "."))
        }
        // Other families: "gemini-4-neon" → "Gemini 4 Neon"; names with spaces or capitals are already readable.
        guard name == name.lowercased(), !name.contains(" ") else { return name }
        return name.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }
}

enum TitleSpacing {
    private static let cache: NSCache<NSString, NSString> = { let c = NSCache<NSString, NSString>(); c.countLimit = 2000; return c }()
    /// A space between Chinese and Latin letters or digits, as in most of the titles.
    static func apply(_ text: String) -> String {
        if text.utf8.allSatisfy({ $0 < 0x80 }) { return text }
        let key = text as NSString
        if let hit = cache.object(forKey: key) { return hit as String }
        var out = "", previous: Character?
        out.reserveCapacity(text.utf8.count + 8)
        for c in text {
            if let p = previous, (isHan(p) && isLatin(c)) || (isLatin(p) && isHan(c)) { out.append(" ") }
            out.append(c); previous = c
        }
        cache.setObject(out as NSString, forKey: key)
        return out
    }
    private static func isHan(_ c: Character) -> Bool {
        c.unicodeScalars.allSatisfy { (0x4E00...0x9FFF).contains($0.value) || (0x3400...0x4DBF).contains($0.value) }
    }
    private static func isLatin(_ c: Character) -> Bool { c.isASCII && (c.isLetter || c.isNumber) }
}

/// Precomputed layout metadata for one transcript page.
/// Never cached globally across sessions: each Conversation / ThreadView owns a single-entry `TranscriptPlanMemo`.
final class TranscriptPlan {
    let blocks: [ActivityBlock]
    let headed: Set<Int>
    let userSide: Set<Int>
    let userImages: (byUser: [Int: [ImageReference]], consumed: Set<Int>)
    let replies: [Int: (text: String, at: Double?, durationMs: Int?)]
    let shownModels: [Int: (model: String, changed: Bool)]
    let contextAttach: (byUser: [Int: [Event]], consumed: Set<Int>)

    init(events: [Event], start: Int, isRunning: Bool) {
        let blocks = ActivityBlock.timeline(events, start: start)
        let headed = Self.headedBlocks(blocks)
        self.blocks = blocks
        self.headed = headed
        self.userSide = Self.userAttachments(blocks)
        self.userImages = Self.groupedUserImages(blocks)
        self.replies = Self.replyEnds(blocks, suppressTrailingCommentary: isRunning)
        self.shownModels = Self.changedModels(blocks, headed: headed)
        self.contextAttach = Self.userContextAttachments(blocks)
    }

    static func userContextAttachments(_ blocks: [ActivityBlock]) -> (byUser: [Int: [Event]], consumed: Set<Int>) {
        var byUser = [Int: [Event]](), consumed = Set<Int>(), pending = [ActivityBlock]()
        for block in blocks {
            if block.isContextOnly {
                pending.append(block)
            } else if !block.isProcess, let e = block.events.first, e.kind == "user", e.backgroundNotice == nil {
                if !pending.isEmpty {
                    byUser[block.id] = pending.flatMap(\.events)
                    for b in pending { consumed.insert(b.id) }
                    pending.removeAll()
                }
            } else {
                pending.removeAll()
            }
        }
        return (byUser, consumed)
    }

    static func replyEnds(_ blocks: [ActivityBlock], suppressTrailingCommentary: Bool = false) -> [Int: (text: String, at: Double?, durationMs: Int?)] {
        var result = [Int: (text: String, at: Double?, durationMs: Int?)]()
        var texts = [String](), last: (id: Int, at: Double?, isCommentary: Bool)?, turnMs = 0, explicitTurnMs: Int?
        func close(final: Bool) {
            if let last, !texts.isEmpty, !(final && suppressTrailingCommentary && last.isCommentary) {
                let dur = explicitTurnMs ?? (turnMs > 0 ? turnMs : nil)
                result[last.id] = (texts.joined(separator: "\n\n"), last.at, dur)
            }
            texts = []; last = nil; turnMs = 0; explicitTurnMs = nil
        }
        for block in blocks {
            if block.isProcess && !block.isContextOnly {
                if let explicit = block.events.first?.turnDurationMs, explicit > 0 { explicitTurnMs = explicit }
                else if let ms = block.effectiveDurationMs { turnMs += ms }
                continue
            }
            guard !block.isProcess, let event = block.events.first else { continue }
            if event.kind == "user" { close(final: false); continue }
            if event.kind == "assistant" {
                texts.append(event.text); last = (block.id, event.at, event.activityType == "commentary")
            }
        }
        close(final: true)
        return result
    }

    static func groupedUserImages(_ blocks: [ActivityBlock]) -> (byUser: [Int: [ImageReference]], consumed: Set<Int>) {
        var byUser = [Int: [ImageReference]](), consumed = Set<Int>()
        var pending = [(id: Int, images: [ImageReference])]()
        var lastUserId: Int? = nil
        for block in blocks {
            if block.isContextOnly { continue }
            if block.isProcess {
                pending.removeAll(); lastUserId = nil; continue
            }
            guard let event = block.events.first else { continue }
            if event.kind == "attachment", let imgs = event.images, !imgs.isEmpty {
                if let uid = lastUserId {
                    byUser[uid, default: []].append(contentsOf: imgs)
                    consumed.insert(block.id)
                } else {
                    pending.append((block.id, imgs))
                }
            } else if event.kind == "user", event.backgroundNotice == nil, event.goalRound == nil {
                if !pending.isEmpty {
                    for p in pending {
                        byUser[block.id, default: []].append(contentsOf: p.images)
                        consumed.insert(p.id)
                    }
                    pending.removeAll()
                }
                lastUserId = block.id
            } else {
                pending.removeAll()
                lastUserId = nil
            }
        }
        return (byUser, consumed)
    }

    static func userAttachments(_ blocks: [ActivityBlock]) -> Set<Int> {
        var result = Set<Int>(), previous: String?
        for block in blocks where !block.isProcess {
            guard let event = block.events.first else { continue }
            if event.kind == "attachment" && (previous == "user" || event.fromUser == true) { result.insert(block.id); continue }
            previous = event.kind
        }
        return result
    }

    static func changedModels(_ blocks: [ActivityBlock], headed: Set<Int>) -> [Int: (model: String, changed: Bool)] {
        let raw = turnModels(blocks, headed: headed)
        var out = [Int: (model: String, changed: Bool)]()
        var previous: String?
        for block in blocks where headed.contains(block.id) {
            guard let model = raw[block.id], !model.isEmpty else { continue }
            if previous == nil {
                out[block.id] = (model, false)
            } else if model != previous {
                out[block.id] = (model, true)
            }
            previous = model
        }
        return out
    }

    static func turnModels(_ blocks: [ActivityBlock], headed: Set<Int>) -> [Int: String] {
        var result = [Int: String](), current: Int?
        for block in blocks {
            if headed.contains(block.id) { current = block.id }
            guard let first = block.events.first else { continue }
            if !block.isProcess && first.kind == "user" && first.backgroundNotice == nil { current = nil; continue }
            if let id = current, result[id] == nil, let model = block.events.first(where: { $0.kind == "assistant" && $0.model != nil })?.model {
                result[id] = model
            }
        }
        return result
    }

    static func headedBlocks(_ blocks: [ActivityBlock]) -> Set<Int> {
        var result = Set<Int>(), awaiting = true
        for block in blocks {
            if block.isContextOnly { continue }
            guard let first = block.events.first else { continue }
            if !block.isProcess && first.kind == "user" { awaiting = true; continue }
            if !block.isProcess && first.kind != "assistant" { continue }
            if awaiting { result.insert(block.id); awaiting = false }
        }
        return result
    }
}

/// Conversation-scoped single-entry memo (plain non-Observable reference type, no SwiftUI state writes).
/// Reuses the last `TranscriptPlan` in O(1) while `(start, revision, isRunning)` matches (when `revision > 0`),
/// or by full `[Event]` equality when a caller omits `revision` (`revision == 0`).
final class TranscriptPlanMemo {
    private var cachedStart = -1
    private var cachedRevision = -1
    private var cachedRunning = false
    private var cachedEvents: [Event]?
    private var cachedPlan: TranscriptPlan?

    func plan(events: [Event], start: Int, revision: Int, isRunning: Bool) -> TranscriptPlan {
        if let plan = cachedPlan, cachedStart == start, cachedRunning == isRunning {
            if revision > 0 && cachedRevision == revision {
                return plan
            }
            if revision == 0 && cachedRevision == 0 && cachedEvents == events {
                return plan
            }
        }
        let fresh = TranscriptPlan(events: events, start: start, isRunning: isRunning)
        cachedStart = start
        cachedRevision = revision
        cachedRunning = isRunning
        cachedEvents = revision == 0 ? events : nil
        cachedPlan = fresh
        return fresh
    }
}
