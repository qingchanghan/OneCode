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
    var durationMs: Int?
    var durationText: String? {
        guard let ms = durationMs, ms >= 0 else { return nil }
        if ms < 1000 { return "< 1 秒" }
        let seconds = ms / 1000
        return seconds < 60 ? "\(seconds) 秒" : "\(seconds / 60) 分 \(seconds % 60) 秒"
    }

    static func timeline(_ items: [Event], start: Int) -> [Self] {
        var blocks = [Self]()
        var pending = [Event]()
        var first = start
        func flush() {
            if !pending.isEmpty { blocks.append(Self(id: first, events: pending, isProcess: true)); pending.removeAll(keepingCapacity: true) }
        }
        for (index, event) in items.enumerated() {
            let position = start + index
            if event.isActivity {
                if let previous = pending.last, previous.turnId != event.turnId { flush() }
                if pending.isEmpty { first = position }
                pending.append(event)
            } else {
                flush()
                blocks.append(Self(id: position, events: [event], isProcess: false))
            }
        }
        flush()
        // A native turn can contain multiple activity runs separated by messages.
        // Show its duration once, next to the final visible run in that turn.
        var timed = Set<String>()
        for i in blocks.indices.reversed() where blocks[i].isProcess {
            guard let event = blocks[i].events.first, let turn = event.turnId,
                  let ms = event.turnDurationMs, timed.insert(turn).inserted else { continue }
            blocks[i].durationMs = ms
        }
        return blocks
    }
}

struct ActivityStep: Identifiable {
    let id: Int
    let event: Event
    var results: [Event] = []

    static func group(_ block: ActivityBlock) -> [Self] {
        var steps = [Self](), calls = [String:Int]()
        for (offset, event) in block.events.enumerated() {
            if event.activityType == "result", let call = event.callID, let index = calls[call] {
                steps[index].results.append(event)
            } else {
                if event.kind == "tool", event.activityType != "result", let call = event.callID { calls[call] = steps.count }
                steps.append(Self(id:block.id+offset,event:event))
            }
        }
        return steps
    }
    var symbol: String {
        if event.activityType == "diff" { return "doc.badge.plus" }
        if event.activityType == "clock" { return "clock" }
        if event.activityType == "goal" { return "target" }
        let name=(event.toolName ?? "").lowercased()
        if name.contains("read") || name == "view" { return "doc.text" }
        if name.contains("grep") || name.contains("glob") || name == "search" || name.contains("find") { return "magnifyingglass" }
        if name.contains("web") || name.contains("fetch") || name.contains("browser") { return "globe" }
        if name.contains("edit") || name.contains("write") || name.contains("patch") { return "pencil" }
        if name.contains("list") || name.contains("directory") || name == "ls" { return "folder" }
        if name.contains("agent") || name == "task" { return "person.2" }
        if name.contains("skill") { return "sparkles" }
        if name.contains("todo") || name.contains("plan") { return "checklist" }
        if event.kind == "tool" { return "terminal" }
        return event.kind == "summary" ? "text.alignleft" : "text.bubble"
    }
    /// One-line description of a run of steps, e.g. "运行 3 条命令 · 读取 2 个文件".
    static func summary(_ steps: [ActivityStep]) -> String {
        // Context the native client injected (project rules, environment, clock, goal).
        let context: Set<String> = ["instructions", "environment", "clock", "goal"]
        if !steps.isEmpty, steps.allSatisfy({ context.contains($0.event.activityType ?? "") }) {
            var seen = [String]()
            for step in steps where !seen.contains(step.event.activityLabel) { seen.append(step.event.activityLabel) }
            return seen.joined(separator: " · ")
        }
        var commands = 0, reads = 0, edits = 0, searches = 0, web = 0, thoughts = 0, other = 0
        for step in steps {
            switch step.symbol {
            case "terminal": commands += 1
            case "doc.text": reads += 1
            case "pencil", "doc.badge.plus": edits += 1
            case "magnifyingglass", "folder": searches += 1
            case "globe": web += 1
            case "text.alignleft": thoughts += 1
            default: other += 1
            }
        }
        var parts = [String]()
        if commands > 0 { parts.append("运行 \(commands) 条命令") }
        if edits > 0 { parts.append("修改 \(edits) 个文件") }
        if reads > 0 { parts.append("读取 \(reads) 个文件") }
        if searches > 0 { parts.append("搜索 \(searches) 次") }
        if web > 0 { parts.append("访问网页 \(web) 次") }
        if parts.isEmpty && steps.count == 1, let only = steps.first {
            // A lone non-tool step (time context, progress note) is clearer by its own label.
            let label = only.event.activityType == "clock" ? only.event.activityLabel : only.title
            return String(label.prefix(60))
        }
        if parts.isEmpty && thoughts > 0 { parts.append("思考") }
        if other > 0 && parts.count < 3 { parts.append(parts.isEmpty ? "\(other) 个步骤" : "其他 \(other) 步") }
        return parts.prefix(3).joined(separator: " · ")
    }
    /// Tool name shown before the title, for native tool calls only.
    var name: String? {
        guard event.kind == "tool", event.activityType == nil, let tool = event.toolName, !tool.isEmpty else { return nil }
        return tool
    }
    private static func firstLine(_ text: String) -> String? {
        text.prefix(600).split(whereSeparator: \.isNewline).lazy
            .map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
    }
    var title: String {
        if event.activityType == "clock" { return event.activityLabel }
        for candidate in [event.summary, event.subject, event.command] {
            if let candidate, let line = Self.firstLine(candidate) { return line }
        }
        if let tool = event.toolName, event.text == tool { return tool }
        let line = Self.firstLine(event.text) ?? event.activityLabel
        // Reasoning summaries start with a Markdown heading ("**Comparing logs**"); show it as text.
        return event.kind == "summary" ? Self.unmarked(line) : line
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
    /// Text the call produced, without repeating its name or command.
    var output: String {
        if !results.isEmpty { return results.map(\.text).joined(separator:"\n") }
        if let cmd=event.command, event.text.hasPrefix(cmd+"\n") { return String(event.text.dropFirst(cmd.count+1)) }
        if event.text == event.toolName || event.text == event.command || event.text == event.subject { return "" }
        return event.text
    }
    var status: String? {
        let state=results.last?.toolStatus ?? event.toolStatus
        if ["failed","error","declined"].contains(state ?? "") { return "失败" }
        if ["completed","success","succeeded"].contains(state ?? "") { return "成功" }
        if state == "inProgress" { return "进行中" }
        return nil
    }
    /// Parsed exit code when the tool output reports one (`[exit code: 0]`, `Exit code: 0`, etc.).
    var exitCode: Int? {
        let tail = String(output.suffix(400))
        let pattern = #"(?:\[exit code:\s*(-?\d+)\]|(?:Exit code|exit code|exited with code):\s*(-?\d+))"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.matches(in: tail, range: NSRange(tail.startIndex..., in: tail)).last else { return nil }
        for g in 1...2 where match.range(at: g).location != NSNotFound {
            if let r = Range(match.range(at: g), in: tail), let code = Int(tail[r]) { return code }
        }
        return nil
    }
}

// MARK: - Markdown

/// A small CommonMark-style block parser for chat replies: headings, paragraphs,
/// nested ordered/unordered/task lists, block quotes, fenced code, tables and rules.
/// Inline syntax is delegated to Foundation's markdown parser.
enum Markdown {
    indirect enum Block: Hashable {
        case heading(Int, String)
        case paragraph(String)
        case code(String, String)
        case quote([Block])
        case list(ordered: Bool, start: Int, items: [Item])
        case table(header: [String], alignments: [Int], rows: [[String]])
        case rule
        case image(alt: String, source: String)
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
        fence(line) != nil || heading(line) != nil || dropIndent(line, 3).hasPrefix(">") || listMarker(line) != nil || isRule(line)
    }

    /// A line made only of `![alt](source)` tokens, e.g. two screenshots side by side.
    static func imagesOnly(_ line: String) -> [Block]? {
        guard let pattern = try? NSRegularExpression(pattern: #"!\[([^\]]*)\]\(<?([^)\s>]+)>?\)"#) else { return nil }
        let ns = line as NSString
        let matches = pattern.matches(in: line, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return nil }
        let rest = pattern.stringByReplacingMatches(in: line, range: NSRange(location: 0, length: ns.length), withTemplate: "")
        guard rest.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        return matches.map { .image(alt: ns.substring(with: $0.range(at: 1)), source: ns.substring(with: $0.range(at: 2))) }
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
            if trimmed.hasPrefix("!["), let images = Self.imagesOnly(trimmed) {
                out.append(contentsOf: images); i += 1; continue
            }
            var para = [trimmed]; i += 1
            while i < lines.count, !blank(lines[i]), !startsBlock(lines[i]) {
                if lines[i].contains("|"), i + 1 < lines.count, separator(lines[i + 1]) != nil { break }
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
                  event.backgroundNotice == nil else { return nil }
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
    /// A space between Chinese and Latin letters or digits, as in most of the titles.
    static func apply(_ text: String) -> String {
        var out = "", previous: Character?
        for c in text {
            if let p = previous, (isHan(p) && isLatin(c)) || (isLatin(p) && isHan(c)) { out.append(" ") }
            out.append(c); previous = c
        }
        return out
    }
    private static func isHan(_ c: Character) -> Bool {
        c.unicodeScalars.allSatisfy { (0x4E00...0x9FFF).contains($0.value) || (0x3400...0x4DBF).contains($0.value) }
    }
    private static func isLatin(_ c: Character) -> Bool { c.isASCII && (c.isLetter || c.isNumber) }
}
