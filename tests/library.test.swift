import Foundation

@main
enum LibraryChecks {
    struct Row: LibrarySession {
        let agent: String
        let title = "会话"
        let id, project: String
        let updated: Double
        init(id: String, project: String, updated: Double, agent: String = "Codex") {
            self.agent = agent
            self.id = id; self.project = project; self.updated = updated
        }
        let archived: Bool? = nil, subagent: Bool? = nil
    }
    static func main() {
        let rows = [Row(id: "a", project: "/one/repo", updated: 5), Row(id: "b", project: "/two/repo", updated: 4), Row(id: "c", project: "/one/repo", updated: 3)]
        for (mode, count) in [(BrowseMode.machine, 2), (.agent, 1), (.project, 3)] {
            let groups = LibraryGroup.make(rows, order: BrowseOrder(mode), search: "", host: { $0.id == "c" ? "mac" : "linux" })
            precondition(groups.count == count && groups.flatMap(\.items).count == 3)
        }
        var order = BrowseOrder(rawValue: "机器")!
        order.toggle(.agent)
        order.toggle(.project)
        precondition(order.levels == [.machine,.agent,.project])
        precondition(BrowseOrder(rawValue: order.rawValue) == order)
        let fixture = rows + [Row(id: "d", project: "/two/repo", updated: 7, agent: "DeepSeek Harness")]
        let host: (Row) -> String = { $0.id == "c" ? "mac" : "linux" }
        let tree = LibraryGroup.make(fixture, order: order, search: "", host: host)
        let linux = tree.first { $0.title == "linux" }!
        let linuxCodex = linux.children.first { $0.title == "Codex" }!
        let macCodex = tree.first { $0.title == "mac" }!.children.first!
        precondition(linux.children.count == 2 && linuxCodex.id != macCodex.id)
        precondition(linuxCodex.children.count == 2 && linuxCodex.children.allSatisfy { $0.items.count == 1 })
        let leaves = tree.flatMap(\.children).flatMap(\.children)
        precondition(Set(leaves.map(\.id)).count == 4 && Set(leaves.flatMap(\.items).map(\.id)) == ["a","b","c","d"])
        let matching = LibraryGroup.make(fixture, order: order, search: "DeepSeek", host: host)
        precondition(matching.count == 1 && matching.first?.children.first?.children.first?.items.first?.id == "d")
        order.toggle(.machine)
        order.toggle(.machine)
        precondition(order.levels == [.agent,.project,.machine])
        precondition(LibraryGroup.make(fixture, order: order, search: "", host: host).first?.title == "DeepSeek Harness")
        precondition(BrowseOrder(rawValue: "机器|机器") == nil)
        let events = ["user","summary","tool","assistant","user","tool","assistant"].map { Event(kind: $0, text: $0, truncated: false) }
        let blocks = ActivityBlock.timeline(events, start: 35)
        precondition(blocks.map(\.id) == [35,36,38,39,40,41] && blocks[1].isProcess && !blocks[2].isProcess)
        let timed = Event(kind: "tool", text: "read", truncated: false, turnId: "a", turnDurationMs: 72000)
        let next = Event(kind: "tool", text: "write", truncated: false, turnId: "b", turnDurationMs: 700)
        let withTimes = ActivityBlock.timeline([timed, events[3], timed, next], start: 100)
        precondition(withTimes.map(\.durationText) == [nil, nil, "1 分 12 秒", "< 1 秒"])
        var call = Event(kind:"tool",text:"exec",truncated:false)
        call.callID="a";call.command="pwd"
        var other=call;other.callID="b";other.command="date"
        var reply=Event(kind:"tool",text:"/work",truncated:false,activityType:"result")
        reply.callID="a"
        let grouped=ActivityStep.group(ActivityBlock(id:50,events:[call,other,reply],isProcess:true))
        precondition(grouped.count==2 && grouped[0].id==50 && grouped[0].title=="pwd" && grouped[0].output=="/work")
        let token = ConnectionToken.encode(Data(repeating: 0x05, count: 32))
        let key = ConnectionToken.encode(Data(repeating: 0x2a, count: 32))
        let url = "https://example.com:8443/#t=\(token)&k=\(key)"
        let first = ConnectionToken(url)!
        let restored = ConnectionToken(first.portable)!
        precondition(restored.origin == "https://example.com:8443" && restored.secret == key && restored.token == token)
        for bad in [url + "&t=x", url.replacingOccurrences(of: "https:", with: "http:"), "HD1.bad.123.456"] {
            precondition(ConnectionToken(bad) == nil)
        }
        print("Single and stacked grouping, path identity, saved order, activity boundaries, token import and restoration passed")
    }
}
