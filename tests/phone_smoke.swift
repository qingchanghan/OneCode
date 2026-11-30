// Opt-in acceptance against two dedicated native test conversations.
// Arguments: local pairing file, Codex test thread ID, DeepSeek test session ID.
import Foundation

@main
struct PhoneSmoke {
    static func main() async throws {
        let args = CommandLine.arguments
        guard args.count == 4 else { throw RelayError("Expected a pairing file and two dedicated test IDs") }
        let link = try String(contentsOfFile: args[1], encoding: .utf8)
        let relay = PhoneRelay(pairing: try Pairing(link: link))
        let catalog = try await relay.call(Command(op: "list"), as: PhoneCatalog.self)
        print("\(catalog.host): \(catalog.sessions.count) sessions")
        for (agent, id) in [("Codex", args[2]), ("DeepSeek Harness", args[3])] {
            guard let session = catalog.sessions.first(where: { $0.agent == agent && $0.id == id }) else {
                throw RelayError("Test conversation absent")
            }
            try await verify(session, using: relay)
        }
    }

    static func verify(_ session: PhoneSession, using relay: PhoneRelay) async throws {
        func command(_ op: String) -> Command { Command(op: op, agent: session.agent, id: session.id) }
        let state = try await relay.call(command("status"), as: Owner.self)
        guard state.connected, !state.running else { throw RelayError("Test conversation is busy or disconnected") }
        let suffix = UUID().uuidString.prefix(8)
        let start = "PHONE-\(suffix)", finish = "STEER-\(suffix)"
        var message = command("send")
        message.text = "先输出 \(start)，随后写出 100 个有编号的中文短句。不要调用工具。"
        let receipt = try await relay.call(message, as: Receipt.self)
        guard receipt.accepted else { throw RelayError("Send not confirmed") }

        var guided = false
        for _ in 0..<20 {
            let current = try await relay.call(command("status"), as: Owner.self)
            if current.connected && current.running && (session.agent != "Codex" || current.turn != nil) {
                var steer = command("steer")
                steer.text = "立即结束列表，最后单独回复 \(finish)。"
                steer.expectedTurnId = current.turn
                guided = try await relay.call(steer, as: Receipt.self).accepted
                break
            }
            try await Task.sleep(for: .milliseconds(300))
        }
        guard guided else { throw RelayError("Steering not confirmed") }
        for _ in 0..<55 {
            let history = try await relay.call(command("history"), as: History.self)
            if history.items.contains(where: { $0.kind == "user" && $0.text.contains(start) }),
               history.items.contains(where: { $0.kind == "assistant" && $0.text.contains(finish) }) {
                print("\(session.agent): verified \(start) / \(finish)")
                return
            }
            try await Task.sleep(for: .seconds(1))
        }
        throw RelayError("Steered reply was not found in native history")
    }
}
