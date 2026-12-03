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
    /// True when an attachment event came from the user's own message.
    var fromUser: Bool? = nil
    var activityType: String? = nil
    var callID, toolName, command, toolStatus: String?
    var subject: String? = nil
    var summary: String? = nil
    /// Unified diff and line counts for file-editing tools (`edit`, `write`, `apply_patch`).
    var diff: String? = nil
    var added: Int? = nil
    var removed: Int? = nil
    /// Epoch milliseconds when the native record wrote this event, if known.
    var at: Double? = nil
    /// Model that wrote this reply, from the native record.
    var model: String? = nil
    /// DeepSeek Harness reports finished background jobs as a user-role message; it is not the user speaking.
    struct BackgroundNotice: Equatable { let job: String; let command: String; let status: String; let exitCode: String? }
    private static let rxBackgroundNotice = try! NSRegularExpression(pattern: #"^background job (\S+) \((?:\w+): ([\s\S]*)\) finished \[status: ([^,\]]+)(?:, exit code: (-?\d+))?\]"#)
    var backgroundNotice: BackgroundNotice? {
        guard kind == "user", text.hasPrefix("background job ") else { return nil }
        guard let m = Self.rxBackgroundNotice.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else {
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

    /// An agent question and the user's answer parsed from `<send_user_message_question_reply>`.
    struct QuestionReply: Hashable {
        let question: String
        let answer: String
    }

    var questionReplies: [QuestionReply]? {
        guard kind == "user" else { return nil }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let opening = "<send_user_message_question_reply>", closing = "</send_user_message_question_reply>"
        guard value.hasPrefix(opening), value.hasSuffix(closing) else { return nil }
        let payload = value.dropFirst(opening.count).dropLast(closing.count)
        guard let rows = try? JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [[String: Any]] else { return nil }
        let pairs = rows.compactMap { row -> QuestionReply? in
            guard let q = row["question"] as? String, let a = row["answer"] as? String else { return nil }
            let qt = q.trimmingCharacters(in: .whitespacesAndNewlines)
            let at = a.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !qt.isEmpty else { return nil }
            return QuestionReply(question: qt, answer: at)
        }
        return pairs.isEmpty ? nil : pairs
    }

    /// Context-only user wrappers injected by native clients (Codex apps, DSH runtime/checkpoint/skill blocks).
    var isContextWrapper: Bool {
        if ["instructions", "environment"].contains(activityType ?? "") { return true }
        guard kind == "user" else { return false }
        let v = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return (v.hasPrefix("<external_codex_apps_") && v.hasSuffix(">"))
            || v.hasPrefix("<system-reminder>")
            || v.hasPrefix("Current runtime context.")
            || v.hasPrefix("This is an automatically generated checkpoint")
            || v.hasPrefix("The approval policy changed")
            || v.hasPrefix("Time sampled while preparing")
            || v == "</compacted-summary>"
            || v.hasPrefix("## Primary Request and Intent")
    }

    var displayText: String {
        guard kind == "user" else { return text }
        // User bubble holds ONLY what the user actually wrote; the agent's question renders in QuestionCard.
        if let replies = questionReplies {
            return replies.map(\.answer).filter { !$0.isEmpty }.joined(separator: "\n")
        }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.hasPrefix("# Files mentioned by the user:"), let request = value.range(of: "\n## My request:\n") {
            let names = value[..<request.lowerBound].components(separatedBy: .newlines).filter { $0.hasPrefix("## ") }
                .map { String($0.dropFirst(3).components(separatedBy: ": ").first ?? "") }
            let content = String(value[request.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !names.isEmpty && !content.isEmpty { return (names.map { "📎 " + $0 } + [content]).joined(separator: "\n") }
        }
        return text
    }
    var activityLabel: String {
        if isContextWrapper && activityType == nil { return "页面上下文" }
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
    /// Progress commentary is promoted to primary prose between collapsed tool runs; context wrappers fold away.
    var isActivity: Bool {
        if activityType == "commentary" { return false }
        if isContextWrapper { return true }
        return ["tool", "summary", "activity"].contains(kind) || activityType != nil
    }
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

struct TodoTask: Codable, Hashable, Identifiable {
    let content: String
    let status: String
    var id: String { "\(status):\(content)" }

    var isCompleted: Bool { status == "completed" || status == "done" }
    var isInProgress: Bool { status == "in_progress" || status == "inProgress" }

    /// Fallback extractor from `todo_write` / `update_plan` event subjects when `History.todos` is absent.
    static func latest(from events: [Event]) -> [TodoTask] {
        guard let ev = events.last(where: {
            let n = ($0.toolName ?? "").lowercased()
            return $0.kind == "tool" && (n.contains("todo") || n.contains("plan")) && !($0.subject ?? "").isEmpty
        }), let subject = ev.subject else { return [] }
        return subject.components(separatedBy: "\n").compactMap { raw in
            let line = raw.trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty else { return nil }
            if line.hasPrefix("✓ ") { return TodoTask(content: String(line.dropFirst(2)), status: "completed") }
            if line.hasPrefix("◌ ") { return TodoTask(content: String(line.dropFirst(2)), status: "in_progress") }
            if line.hasPrefix("○ ") { return TodoTask(content: String(line.dropFirst(2)), status: "pending") }
            return TodoTask(content: line, status: "pending")
        }
    }

    static func summary(_ tasks: [TodoTask]) -> String {
        let done = tasks.filter(\.isCompleted).count
        let active = tasks.filter(\.isInProgress).count
        let pending = tasks.count - done - active
        if done == tasks.count { return "\(done) 全部完成" }
        var parts = [String]()
        if done > 0 { parts.append("\(done) 已完成") }
        if active > 0 { parts.append("\(active) 进行中") }
        if pending > 0 { parts.append("\(pending) 待开始") }
        return parts.joined(separator: " · ")
    }
}

struct History: Decodable { let revision: String?; let items: [Event]; let total, start: Int; let usage: Usage?; let goal: NativeGoal?; let quota: NativeQuota?; var todos: [TodoTask]? = nil; var metrics: SessionMetrics? = nil }
struct QueuedMessage: Codable, Identifiable, Equatable {
    let id: String
    let text: String
    let target: String?
}
struct Owner: Decodable {
    let connected, running: Bool
    let detail, turn: String?
    var canQueue: Bool? = nil
    var queued: [QueuedMessage]? = nil
}
struct Receipt: Decodable { let accepted: Bool }
