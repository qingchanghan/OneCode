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
        return clean.split(whereSeparator: \.isNewline).first.map(String.init) ?? clean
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
        let name=(event.toolName ?? "").lowercased()
        if name.contains("read") { return "book" }
        if name.contains("search") || name.contains("grep") { return "magnifyingglass" }
        if name.contains("list") { return "folder" }
        if event.kind == "tool" { return "terminal" }
        return event.kind == "summary" ? "text.alignleft" : "text.bubble"
    }
    var title: String {
        if let command=event.command { return command.components(separatedBy:.newlines).first ?? command }
        if event.activityType == "clock" { return event.activityLabel }
        return String(event.text.prefix(150)).components(separatedBy:.newlines).first ?? event.activityLabel
    }
    var output: String {
        if !results.isEmpty { return results.map(\.text).joined(separator:"\n") }
        if let cmd=event.command, event.text.hasPrefix(cmd+"\n") { return String(event.text.dropFirst(cmd.count+1)) }
        if event.command != nil && (event.text == event.toolName || event.text == event.command) { return "" }
        return event.text
    }
    var status: String? {
        let state=results.last?.toolStatus ?? event.toolStatus
        if ["failed","error","declined"].contains(state ?? "") { return "失败" }
        if ["completed","success","succeeded"].contains(state ?? "") { return "成功" }
        if state == "inProgress" { return "进行中" }
        return nil
    }
}
