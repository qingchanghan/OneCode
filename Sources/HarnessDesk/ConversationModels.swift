import Foundation

struct ImageReference: Decodable, Hashable { let name: String; let index, part: Int; let nativeId: String? }
struct ImageBytes: Decodable { let data, mediaType: String }
struct NativeGoal: Decodable { let objective, status: String; let tokensUsed, tokenBudget: Int? }
struct LimitWindow: Decodable { let label: String?; let usedPercent: Double; let windowDurationMins, resetsAt: Int? }
struct NativeQuota: Decodable { let plan, detail: String?; let limits: [LimitWindow]? }
struct ModelChoice: Decodable, Identifiable {
    let model, label: String
    let provider: String?
    let efforts, tiers: [String]
    var defaultEffort: String? = nil
    var isDefault: Bool? = nil
    var id: String { (provider ?? "") + "/" + model }
}
struct NativeContext: Decodable { let contextWindow, pressureTokens, projectedTokens: Int? }
struct NativeInfo: Decodable {
    let context: NativeContext?
    let models: [ModelChoice]
    let model, provider, effort, plan: String?
    var serviceTier: String? = nil
    let limits: [LimitWindow]?
    let goal: NativeGoal?
    let notes: [String]?
}

struct Event: Decodable, Hashable {
    let kind, text: String
    let truncated: Bool
    var turnId: String? = nil
    var turnDurationMs: Int? = nil
    var images: [ImageReference]? = nil
    var activityType: String? = nil
    var callID, toolName, command, toolStatus: String?
    var subject: String? = nil
    var summary: String? = nil
    /// Epoch milliseconds when the native record wrote this event, if known.
    var at: Double? = nil
    /// Model that wrote this reply, from the native record.
    var model: String? = nil
    /// DeepSeek Harness reports finished background jobs as a user-role message; it is not the user speaking.
    struct BackgroundNotice: Equatable { let job: String; let command: String; let status: String; let exitCode: String? }
    var backgroundNotice: BackgroundNotice? {
        guard kind == "user", text.hasPrefix("background job ") else { return nil }
        let pattern = #"^background job (\S+) \((?:\w+): ([\s\S]*)\) finished \[status: ([^,\]]+)(?:, exit code: (-?\d+))?\]"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let m = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else {
            let job = text.dropFirst("background job ".count).split(separator: " ").first.map(String.init) ?? ""
            return BackgroundNotice(job: job, command: "", status: "", exitCode: nil)
        }
        func group(_ i: Int) -> String? { Range(m.range(at: i), in: text).map { String(text[$0]) } }
        return BackgroundNotice(job: group(1) ?? "", command: group(2) ?? "", status: group(3) ?? "", exitCode: group(4))
    }

    /// "第 20/256 轮" when this user message is DeepSeek Harness's automatic goal continuation.
    var goalRound: String? {
        guard kind == "user" else { return nil }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.hasPrefix("<goal_round>"), value.hasSuffix("</goal_round>") else { return nil }
        let round = value.components(separatedBy: "\n").first { $0.hasPrefix("Round:") }?
            .replacingOccurrences(of: "Round:", with: "").trimmingCharacters(in: .whitespaces)
        return round.map { "第 \($0) 轮" } ?? ""
    }

    var displayText: String {
        guard kind == "user" else { return text }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let opening = "<send_user_message_question_reply>", closing = "</send_user_message_question_reply>"
        if value.hasPrefix(opening), value.hasSuffix(closing) {
            let payload = value.dropFirst(opening.count).dropLast(closing.count)
            if let answers = try? JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [[String: Any]] {
                let pairs = answers.compactMap { row -> String? in
                    guard let question = row["question"] as? String, let answer = row["answer"] as? String else { return nil }
                    return question + "\n" + answer
                }
                if !pairs.isEmpty && pairs.count == answers.count { return pairs.joined(separator: "\n\n") }
            }
        }
        if value.hasPrefix("# Files mentioned by the user:"), let request = value.range(of: "\n## My request:\n") {
            let names = value[..<request.lowerBound].components(separatedBy: .newlines).filter { $0.hasPrefix("## ") }
                .map { String($0.dropFirst(3).components(separatedBy: ": ").first ?? "") }
            let content = String(value[request.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !names.isEmpty && !content.isEmpty { return (names.map { "📎 " + $0 } + [content]).joined(separator: "\n") }
        }
        return text
    }
    var activityLabel: String {
        switch activityType {
        case "clock": return "时间上下文"
        case "goal": return "目标"
        case "instructions": return "项目说明"
        case "environment": return "运行环境"
        case "diff": return "文件修改"
        case "result": return "工具结果"
        default:
            switch kind {
            case "summary": return "思考摘要"
            case "tool": return "工具调用"
            default: return "进展"
            }
        }
    }
    var isActivity: Bool { ["tool", "summary", "activity"].contains(kind) || activityType != nil }
}
struct Usage: Decodable {
    let prompt, output, cached, window, fresh: Int?
    let ttftMs, tokensPerSecond, cost: Double?
    let currency: String?
    let unpriced: Int?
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
struct SessionMetrics: Decodable {
    struct Activity: Decodable {
        let turns, steps, llmMs, toolMs, turnMs, ttftMs, ttftSteps, decodeTokens, decodeMs: Int?
        /// "response" when the reader could only time whole model responses
        /// (Codex), so the speed includes time-to-first-token.
        var decodeBasis: String? = nil
        var throughputIsEstimate: Bool { decodeBasis == "response" }
        var meanTTFT: Double? {
            guard let ttftMs, let ttftSteps, ttftSteps > 0 else { return nil }
            return Double(ttftMs) / Double(ttftSteps)
        }
        var throughput: Double? {
            guard let decodeTokens, let decodeMs, decodeMs > 0 else { return nil }
            return 1000 * Double(decodeTokens) / Double(decodeMs)
        }
    }
    struct Tokens: Decodable {
        let total, prompt, unpriced: Int?
        let counts: [String: Int]?
        let fees: [String: Double]?
        let missing: [String]?
        let cost: Double?
        let currency: String?
        var hitRatio: Double? {
            guard let read = counts?["cacheRead"], let prompt, prompt > 0, read <= prompt else { return nil }
            return Double(read) / Double(prompt)
        }
    }
    struct Context: Decodable {
        let used, window, systemTokens, toolsTokens, messageTokens: Int?
        let projected: Bool?
        var source: String? = nil
        var ratio: Double? {
            guard let used, let window, window > 0 else { return nil }
            return min(1, Double(used) / Double(window))
        }
    }
    let activity: Activity?
    let tokens: Tokens?
    let context: Context?
}

struct History: Decodable { let revision: String?; let items: [Event]; let total, start: Int; let usage: Usage?; let goal: NativeGoal?; let quota: NativeQuota?; var metrics: SessionMetrics? = nil }
struct Owner: Decodable { let connected, running: Bool; let detail, turn: String?; var canQueue: Bool? = nil }
struct Receipt: Decodable { let accepted: Bool }
