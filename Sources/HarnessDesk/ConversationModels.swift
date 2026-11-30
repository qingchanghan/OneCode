import Foundation

struct Event: Decodable, Hashable {
    let kind, text: String
    let truncated: Bool
    var activityType: String? = nil
    var isActivity: Bool { ["tool", "summary", "activity"].contains(kind) || activityType != nil }
}
struct Usage: Decodable {
    let prompt, output, cached, window, fresh: Int?
    var description: String {
        var parts = [String]()
        if let prompt { parts.append("输入 " + prompt.formatted()) }
        else if let fresh { parts.append("未缓存输入 " + fresh.formatted()) }
        if let output { parts.append("输出 " + output.formatted()) }
        if let cached, let prompt, prompt > 0, cached <= prompt {
            parts.append("缓存命中 " + (Double(cached) / Double(prompt)).formatted(.percent.precision(.fractionLength(1))))
        } else if let cached { parts.append("缓存读取 " + cached.formatted()) }
        if let window { parts.append("上下文窗口 " + window.formatted()) }
        return parts.joined(separator:"  ·  ")
    }
}
struct History: Decodable { let items: [Event]; let total, start: Int; let usage: Usage? }
struct Owner: Decodable { let connected, running: Bool; let detail, turn: String?; var canQueue: Bool? = nil }
struct Receipt: Decodable { let accepted: Bool }
