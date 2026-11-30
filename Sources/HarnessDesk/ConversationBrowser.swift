import Foundation

enum BrowseMode: String, CaseIterable {
    case machine = "机器", agent = "Agent", project = "项目"
    var symbol: String {
        switch self { case .machine: return "desktopcomputer"; case .agent: return "command"; case .project: return "folder" }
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
    var folderName: String { project.isEmpty ? "无项目" : URL(fileURLWithPath: project).lastPathComponent }
}

struct LibraryGroup<Item: LibrarySession>: Identifiable {
    struct Key: Hashable { let mode: BrowseMode; let host: String; let value: String }
    let id: Key
    let title: String
    let detail: String
    let items: [Item]

    static func make(_ sessions: [Item], mode: BrowseMode, search: String, host: (Item) -> String) -> [Self] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let matching = sessions.filter { s in
            query.isEmpty || [s.title, s.id, s.project, s.agent, host(s)].contains { $0.localizedCaseInsensitiveContains(query) }
        }
        let groups = Dictionary(grouping: matching) { s in
            switch mode {
            case .machine: return Key(mode: mode, host: host(s), value: host(s))
            case .agent: return Key(mode: mode, host: "", value: s.agent)
            case .project: return Key(mode: mode, host: host(s), value: s.project)
            }
        }
        return groups.map { key, items in
            let ordered = items.sorted {
                if $0.updated == $1.updated { return (host($0), $0.agent, $0.id) < (host($1), $1.agent, $1.id) }
                return $0.updated > $1.updated
            }
            let title = mode == .project ? ordered[0].folderName : key.value
            let detail = mode == .project ? [key.host, key.value].filter { !$0.isEmpty }.joined(separator: " · ") : ""
            return Self(id: key, title: title, detail: detail, items: ordered)
        }.sorted {
            let a = $0.items[0].updated, b = $1.items[0].updated
            return a == b ? ($0.title, $0.id.host, $0.id.value) < ($1.title, $1.id.host, $1.id.value) : a > b
        }
    }
}

struct ActivityBlock: Identifiable {
    let id: Int
    let events: [Event]
    let isProcess: Bool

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
                if pending.isEmpty { first = position }
                pending.append(event)
            } else {
                flush()
                blocks.append(Self(id: position, events: [event], isProcess: false))
            }
        }
        flush()
        return blocks
    }
}
