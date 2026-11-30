import Foundation

@main
enum LibraryChecks {
    struct Row: LibrarySession {
        let agent = "Codex"
        let title = "会话"
        let id, project: String
        let updated: Double
        init(id: String, project: String, updated: Double) {
            self.id = id; self.project = project; self.updated = updated
        }
        let archived: Bool? = nil, subagent: Bool? = nil
    }
    static func main() {
        let rows = [Row(id: "a", project: "/one/repo", updated: 5), Row(id: "b", project: "/two/repo", updated: 4), Row(id: "c", project: "/one/repo", updated: 3)]
        for (mode, count) in [(BrowseMode.machine, 2), (.agent, 1), (.project, 3)] {
            let groups = LibraryGroup.make(rows, mode: mode, search: "", host: { $0.id == "c" ? "mac" : "linux" })
            precondition(groups.count == count && groups.flatMap(\.items).count == 3)
        }
        let events = ["user","summary","tool","assistant","user","tool","assistant"].map { Event(kind: $0, text: $0, truncated: false) }
        let blocks = ActivityBlock.timeline(events, start: 35)
        precondition(blocks.map(\.id) == [35,36,38,39,40,41] && blocks[1].isProcess && !blocks[2].isProcess)
        let token = ConnectionToken.encode(Data(repeating: 0x05, count: 32))
        let key = ConnectionToken.encode(Data(repeating: 0x2a, count: 32))
        let url = "https://example.com:8443/#t=\(token)&k=\(key)"
        let first = ConnectionToken(url)!
        let restored = ConnectionToken(first.portable)!
        precondition(restored.origin == "https://example.com:8443" && restored.secret == key && restored.token == token)
        for bad in [url + "&t=x", url.replacingOccurrences(of: "https:", with: "http:"), "HD1.bad.123.456"] {
            precondition(ConnectionToken(bad) == nil)
        }
        print("3 grouping modes, project identity, activity boundaries, token import and restoration passed")
    }
}
