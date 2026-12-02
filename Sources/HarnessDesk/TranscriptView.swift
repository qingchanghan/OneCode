import SwiftUI

/// Precomputed layout metadata for one transcript page so SwiftUI body re-evaluations
/// (from typing, hover, status or metrics updates) do an O(1) cache lookup instead of rebuilding blocks.
private final class TranscriptPlan {
    let blocks: [ActivityBlock]
    let headed: Set<Int>
    let userSide: Set<Int>
    let userImages: (byUser: [Int: [ImageReference]], consumed: Set<Int>)
    let replies: [Int: (text: String, at: Double?, durationMs: Int?)]
    let shownModels: [Int: (model: String, changed: Bool)]
    let contextAttach: (byUser: [Int: [Event]], consumed: Set<Int>)

    init(events: [Event], start: Int, isRunning: Bool) {
        let blocks = ActivityBlock.timeline(events, start: start)
        let headed = TranscriptView.headedBlocks(blocks)
        self.blocks = blocks
        self.headed = headed
        self.userSide = TranscriptView.userAttachments(blocks)
        self.userImages = TranscriptView.groupedUserImages(blocks)
        self.replies = TranscriptView.replyEnds(blocks, suppressTrailingCommentary: isRunning)
        self.shownModels = TranscriptView.changedModels(blocks, headed: headed)
        self.contextAttach = TranscriptView.userContextAttachments(blocks)
    }

    private static let cache: NSCache<NSString, TranscriptPlan> = {
        let c = NSCache<NSString, TranscriptPlan>(); c.countLimit = 24; return c
    }()

    static func get(events: [Event], start: Int, revision: Int, isRunning: Bool) -> TranscriptPlan {
        // Key includes first/last event identity so different conversations with the same revision never collide.
        let firstHash = events.first?.text.prefix(40).hashValue ?? 0
        let lastHash = events.last?.text.suffix(40).hashValue ?? 0
        let key = "\(start):\(revision):\(events.count):\(isRunning ? 1 : 0):\(firstHash):\(lastHash)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let plan = TranscriptPlan(events: events, start: start, isRunning: isRunning)
        cache.setObject(plan, forKey: key)
        return plan
    }
}

struct TranscriptView: View {
    let events: [Event]
    let start: Int
    let agent: String
    /// Monotonic counter incremented when `events` changes, used to key `TranscriptPlan.cache`.
    var revision: Int = 0
    /// Kept for call-site compatibility; actual font sizing flows via @Environment(\.readingSize).
    var readingSize: CGFloat = 13
    /// True while the newest turn is still streaming (suppresses a premature footer on mid-turn commentary).
    var isRunning: Bool = false
    /// Message block that matches the find bar, highlighted.
    var highlight: Int? = nil
    @State private var expanded = Set<Int>()
    @State private var details = Set<Int>()
    @State private var rangeAnchor: Int?
    @Environment(\.colorScheme) private var scheme

    private var expandAll = false
    /// Development aid: ONECODE_TOUR_EXPAND=2 also opens every step detail; =3 opens outputs too.
    private var expandLevel: Int {
        Int(ProcessInfo.processInfo.environment["ONECODE_TOUR_EXPAND"] ?? "") ?? (expandAll ? 1 : 0)
    }
    init(events: [Event], start: Int, agent: String, revision: Int = 0, readingSize: CGFloat = 13, isRunning: Bool = false, expandAll: Bool = false, highlight: Int? = nil) {
        self.events = events; self.start = start; self.agent = agent; self.revision = revision
        self.readingSize = readingSize; self.isRunning = isRunning; self.highlight = highlight; self.expandAll = expandAll
        if expandAll {
            let all = Set(start..<(start + events.count))
            _expanded = State(initialValue: all); _details = State(initialValue: all)
        }
    }

    var body: some View {
        let plan = TranscriptPlan.get(events: events, start: start, revision: revision, isRunning: isRunning)
        let blocks = plan.blocks
        let headed = plan.headed
        let userSide = plan.userSide
        let userImages = plan.userImages
        let replies = plan.replies
        let shownModels = plan.shownModels
        let contextAttach = plan.contextAttach
        let skipped = contextAttach.consumed.union(userImages.consumed)
        let range = self.range
        ForEach(Array(blocks.enumerated()), id: \.element.id) { index, block in
            if skipped.contains(block.id) {
                EmptyView()
            } else {
                let prev = index > 0 ? blocks[index - 1] : nil
                let isTurnStart = Self.startsNewTurn(block, after: prev, consumed: skipped, all: blocks, index: index, replies: replies)
                Group {
                    if block.isProcess {
                        VStack(alignment: .leading, spacing: 10) {
                            if headed.contains(block.id) { byline(shownModels[block.id]) }
                            processCard(block)
                        }
                    } else if let event = block.events.first, let notice = event.backgroundNotice {
                        NoticeRow(notice: notice, at: event.at).id("block-\(block.id)")
                    } else if let event = block.events.first, let qa = event.questionReplies {
                        // Agent question lives on the assistant side; user bubble contains ONLY the user's answer.
                        VStack(alignment: .leading, spacing: 12) {
                            QuestionCard(agent: agent, pairs: qa)
                            if !event.displayText.isEmpty {
                                MessageRow(event: event, position: block.id, fromUser: true)
                            }
                            if let attached = contextAttach.byUser[block.id] {
                                ContextAttachmentStrip(events: attached)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .id("block-\(block.id)")
                        .environment(\.messageRange, range)
                    } else if let event = block.events.first {
                        Group {
                            if let reply = replies[block.id] {
                                ReplyEnd(text: reply.text, at: reply.at, durationMs: reply.durationMs) {
                                    messageColumn(block, event, headed: headed, userSide: userSide, models: shownModels,
                                                  attachedContext: contextAttach.byUser[block.id], attachedImages: userImages.byUser[block.id])
                                }
                            } else {
                                messageColumn(block, event, headed: headed, userSide: userSide, models: shownModels,
                                              attachedContext: contextAttach.byUser[block.id], attachedImages: userImages.byUser[block.id])
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background {
                            if highlight == block.id {
                                RoundedRectangle(cornerRadius: 10).fill(Color.yellow.opacity(scheme == .dark ? 0.06 : 0.12)).padding(-8)
                                    .overlay(alignment: .leading) {
                                        Capsule(style: .circular).fill(Color.yellow.opacity(0.85)).frame(width: 3).padding(.leading, -14).padding(.vertical, -4)
                                    }
                            }
                        }
                        .id("block-\(block.id)")
                        .environment(\.messageRange, range)
                        .transition(.opacity)
                    }
                }
                // Three-tier spacing: 32 pt between turns (22 + base 10), 10 pt within a turn.
                .padding(.top, isTurnStart ? 22 : 0)
            }
        }
    }

    /// Blocks whose message text contains `query`, in order.
    static func matches(_ events: [Event], start: Int, query: String) -> [Int] {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return [] }
        return ActivityBlock.timeline(events, start: start).compactMap { block in
            guard !block.isProcess, let e = block.events.first else { return nil }
            let shown = e.goalRound.map { "自动继续目标 " + $0 } ?? (e.kind == "user" ? e.displayText : e.text)
            return shown.localizedCaseInsensitiveContains(q) ? block.id : nil
        }
    }

    private func byline(_ badge: (model: String, changed: Bool)?) -> some View {
        HStack(spacing: 7) {
            AgentMark(agent: agent, size: 18)
            Text(agent).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.text2(scheme))
            if let badge, !badge.model.isEmpty {
                Text(verbatim: ModelName.pretty(badge.model))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(badge.changed ? Theme.accent(scheme) : Theme.text2(scheme))
                    .padding(.horizontal, 6).frame(height: 18)
                    .background(badge.changed ? Theme.accentSoft(scheme) : Theme.subtle(scheme),
                                in: RoundedRectangle(cornerRadius: Theme.Radius.chip, style: .continuous))
                    .help(badge.changed ? "模型切换为 \(badge.model)" : badge.model)
            }
        }
    }

    @ViewBuilder private func messageColumn(_ block: ActivityBlock, _ event: Event, headed: Set<Int>, userSide: Set<Int>,
                                            models: [Int: (model: String, changed: Bool)] = [:],
                                            attachedContext: [Event]? = nil,
                                            attachedImages: [ImageReference]? = nil) -> some View {
        VStack(alignment: event.kind == "user" ? .trailing : .leading, spacing: 6) {
            if event.kind == "assistant" && headed.contains(block.id) { byline(models[block.id]) }
            // User-uploaded screenshots sit right-aligned in a compact strip above the user bubble.
            if let attachedImages, !attachedImages.isEmpty {
                HStack(spacing: 6) {
                    ForEach(attachedImages, id: \.self) { InlineImage(reference: $0, compact: true) }
                }
            }
            MessageRow(event: event, position: block.id, fromUser: event.kind == "attachment" && (userSide.contains(block.id) || event.fromUser == true))
            if let attachedContext, !attachedContext.isEmpty {
                ContextAttachmentStrip(events: attachedContext)
            }
        }.frame(maxWidth: .infinity, alignment: event.kind == "user" ? .trailing : .leading)
        .overlay(alignment: .leading) {
            if rangeAnchor == block.id {
                Capsule(style: .circular).fill(Theme.ink).frame(width: 3).padding(.leading, -14).padding(.vertical, -2)
                    .help("多选起点：在另一条消息上右键「复制从标记处到这里」")
            }
        }
    }

    var range: MessageRange {
        MessageRange(anchor: rangeAnchor, setAnchor: { rangeAnchor = $0 },
                     count: { MessageSpan.messages(events, start: start, $0, $1).count },
                     copy: { Clipboard.copy(MessageSpan.rangeMarkdown(events, start: start, agent: agent, $0, $1)) })
    }

    /// True when `block` starts a new visual turn (32 pt separation instead of 10 pt within a turn).
    /// When the previous block already carries a `ReplyEnd` footer (28 pt), do not stack another 22 pt on top.
    private static func startsNewTurn(_ block: ActivityBlock, after prev: ActivityBlock?, consumed: Set<Int>,
                                      all: [ActivityBlock], index: Int,
                                      replies: [Int: (text: String, at: Double?, durationMs: Int?)]) -> Bool {
        var i = index - 1
        while i >= 0 && consumed.contains(all[i].id) { i -= 1 }
        guard i >= 0 else { return false }
        let prior = all[i]
        if replies[prior.id] != nil { return false }
        let curIsUser = !block.isProcess && block.events.first?.kind == "user" && block.events.first?.backgroundNotice == nil && block.events.first?.questionReplies == nil
        let prevIsUser = !prior.isProcess && prior.events.first?.kind == "user" && prior.events.first?.backgroundNotice == nil
        if curIsUser { return true }
        if prevIsUser && (block.isProcess || block.events.first?.kind == "assistant") { return true }
        return false
    }

    /// Context-only blocks (project instructions, runtime environment) right before a user bubble attach under it.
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

    /// The last message block of each reply, with full Markdown, finish time, and total turn duration.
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

    /// Attachments immediately BEFORE or AFTER a user message belong to that user message and render
    /// right-aligned as compact thumbnails above the user bubble (DSH & Codex emit images before text).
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
                    // Trailing attachment directly after a user message (e.g. Codex trailing image).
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

    /// Attachments that directly follow a user message belong to that message.
    static func userAttachments(_ blocks: [ActivityBlock]) -> Set<Int> {
        var result = Set<Int>(), previous: String?
        for block in blocks where !block.isProcess {
            guard let event = block.events.first else { continue }
            if event.kind == "attachment" && (previous == "user" || event.fromUser == true) { result.insert(block.id); continue }
            previous = event.kind
        }
        return result
    }

    /// Model badge shown only on the first turn that has a model and whenever the model changes (Item 11).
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

    /// The model of each turn, keyed by the block that carries the byline.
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

    /// The first block of each agent turn (tool steps or a reply) carries the agent's name.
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

    @ViewBuilder private func mergedDetail(_ group: MergedStep) -> some View {
        let diffs = group.steps.compactMap(\.diffText)
        if group.isEdit && !diffs.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(diffs.enumerated()), id: \.offset) { _, diff in
                    CodePanel(fenced: "diff\n" + diff)
                }
            }
        } else if group.isTodo {
            let latest = group.steps.last?.event.subject ?? ""
            TodoStepDetail(text: latest)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(group.steps) { step in
                    if step.event.activityType == "diff" { CodePanel(fenced: "diff\n" + step.event.text) }
                    else if step.event.kind == "summary" { ReasoningText(text: step.event.text) }
                    else { StepDetail(step: step, initiallyOpen: expandLevel >= 3) }
                }
            }
        }
    }

    private func mergedRow(_ item: MergedStep, indented: Bool) -> some View {
        let visible = expandLevel >= 2 || details.contains(item.id)
        let shownTitle = (item.typeTag == "等待" && item.title.hasPrefix("等待"))
            ? item.title.dropFirst(2).trimmingCharacters(in: .whitespaces) : item.title
        return VStack(alignment: .leading, spacing: 2) {
            Button {
                withAnimation(Theme.spring) { if !details.insert(item.id).inserted { details.remove(item.id) } }
            } label: {
                HStack(spacing: 7) {
                    StepNode(status: item.status)
                    // Fixed-width type pill on EVERY row so titles align in a crisp vertical column (Item 4).
                    Text(verbatim: item.typeTag)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(item.isTodo ? Theme.accent(scheme) : Theme.text2(scheme))
                        .frame(width: 38, height: 17)
                        .background(item.isTodo ? Theme.accentSoft(scheme) : Theme.subtle(scheme),
                                    in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        .fixedSize()
                    Text(verbatim: shownTitle.isEmpty ? item.title : shownTitle)
                        .font(item.isMonospaceTitle ? .system(size: 12, design: .monospaced) : .system(size: 12.5))
                        .foregroundStyle(item.failed ? Theme.error(scheme) : Theme.text1(scheme).opacity(0.86))
                        .lineLimit(1).truncationMode(.tail)
                    if item.count > 1 {
                        Text("×\(item.count)")
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(Theme.text3(scheme))
                            .padding(.horizontal, 4).frame(height: 16)
                            .background(Theme.subtle(scheme), in: RoundedRectangle(cornerRadius: 4))
                            .fixedSize()
                    }
                    Spacer(minLength: 8)
                    // Edit steps show +N −M line deltas instead of "exit 0 · 1 行" (Item 3).
                    if item.isEdit, (item.addedLines != nil || item.removedLines != nil) {
                        HStack(spacing: 4) {
                            if let a = item.addedLines, a > 0 {
                                Text("+\(a)").foregroundStyle(Theme.ok(scheme))
                            }
                            if let r = item.removedLines, r > 0 {
                                Text("−\(r)").foregroundStyle(Theme.error(scheme))
                            }
                        }.font(.system(size: 11, weight: .medium, design: .monospaced)).monospacedDigit().fixedSize()
                    }
                    if item.failed {
                        Text(item.exitCode.map { "exit \($0)" } ?? "失败")
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(Theme.error(scheme))
                            .padding(.horizontal, 5).frame(height: 17)
                            .background(Theme.error(scheme).opacity(scheme == .dark ? 0.16 : 0.10),
                                        in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    // Unified duration rule: show ONLY when > 5 seconds, always in Chinese (Items 4 & 8).
                    if let dur = item.shortDuration {
                        Text(verbatim: dur).font(.system(size: 11))
                            .foregroundStyle(Theme.text3(scheme)).monospacedDigit().fixedSize()
                    }
                }.padding(.vertical, 4).padding(.horizontal, 6).contentShape(Rectangle())
            }.buttonStyle(ProcessRowStyle()).accessibilityValue(visible ? "已展开" : "已收起")
            if visible {
                mergedDetail(item)
                    .padding(.leading, indented ? 26 : 30).padding(.bottom, 6)
                    .transition(.opacity)
            }
        }
    }

    private func processCard(_ block: ActivityBlock) -> some View {
        let steps = block.steps
        let phases = ActivityPhase.group(steps)
        let positions = block.id..<(block.id + block.events.count)
        let open = expandAll || !expanded.isDisjoint(with: positions)
        let failed = steps.contains(where: \.failed)
        let running = steps.contains(where: { $0.status == "进行中" })
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(Theme.spring) {
                    if open { expanded.subtract(positions) } else { expanded.formUnion(positions) }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold))
                        .foregroundStyle(Theme.text3(scheme))
                        .rotationEffect(.degrees(open ? 90 : 0)).frame(width: 11)
                    if running {
                        AccentSpinner(size: 11, lineWidth: 1.6)
                    } else if failed {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.error(scheme)).font(.system(size: 11))
                    } else {
                        Image(systemName: "checkmark.circle").foregroundStyle(Theme.ok(scheme).opacity(0.85)).font(.system(size: 11))
                    }
                    Text(ActivityStep.summary(steps)).lineLimit(1)
                    if let duration = block.durationText {
                        Text("·").foregroundStyle(Theme.text3(scheme))
                        Text(duration).foregroundStyle(Theme.text3(scheme)).monospacedDigit()
                    }
                    Spacer(minLength: 0)
                }.font(.system(size: 12.5)).foregroundStyle(Theme.text2(scheme))
                    .padding(.vertical, 5).padding(.horizontal, 6).contentShape(Rectangle())
            }.buttonStyle(ProcessRowStyle()).accessibilityValue(open ? "已展开" : "已收起")
            if open {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(phases) { phase in
                        if let heading = phase.heading {
                            // Reasoning ("思考") phase heading: clicking reveals full Markdown reasoning prose;
                            // child operations indent cleanly beneath it (Item 4).
                            let proseOpen = expandLevel >= 2 || details.contains(heading.id)
                            VStack(alignment: .leading, spacing: 2) {
                                Button {
                                    withAnimation(Theme.spring) {
                                        if !details.insert(heading.id).inserted { details.remove(heading.id) }
                                    }
                                } label: {
                                    HStack(spacing: 7) {
                                        Image(systemName: "sparkles").font(.system(size: 10.5)).foregroundStyle(Theme.accent(scheme))
                                            .frame(width: 14)
                                        Text("思考").font(.system(size: 10.5, weight: .medium))
                                            .foregroundStyle(Theme.accent(scheme))
                                            .frame(width: 38, height: 17)
                                            .background(Theme.accentSoft(scheme), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                            .fixedSize()
                                        Text(verbatim: heading.title)
                                            .font(.system(size: 12.5, weight: .medium))
                                            .foregroundStyle(Theme.text1(scheme).opacity(0.9))
                                            .lineLimit(1).truncationMode(.tail)
                                        Spacer(minLength: 4)
                                        Image(systemName: "chevron.right").font(.system(size: 8.5, weight: .semibold))
                                            .foregroundStyle(Theme.text3(scheme)).rotationEffect(.degrees(proseOpen ? 90 : 0))
                                    }.padding(.vertical, 5).padding(.horizontal, 6).contentShape(Rectangle())
                                }.buttonStyle(ProcessRowStyle())
                                if proseOpen {
                                    ReasoningText(text: heading.event.text)
                                        .padding(.leading, 26).padding(.bottom, 4).transition(.opacity)
                                }
                                if !phase.items.isEmpty {
                                    VStack(alignment: .leading, spacing: 1) {
                                        ForEach(phase.items) { item in mergedRow(item, indented: true) }
                                    }
                                    .padding(.leading, 18)
                                    .overlay(alignment: .leading) {
                                        Capsule(style: .circular).fill(Theme.border(scheme)).frame(width: 1.5)
                                            .padding(.leading, 12).padding(.vertical, 6)
                                    }
                                }
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 1) {
                                ForEach(phase.items) { item in mergedRow(item, indented: false) }
                            }
                        }
                    }
                }
                .padding(.leading, 6)
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Quiet row with a hover wash, for process summaries and steps.
struct ProcessRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Row(configuration: configuration) }
    private struct Row: View {
        let configuration: ButtonStyleConfiguration
        @State private var hovering = false
        var body: some View {
            configuration.label
                .background(Color.primary.opacity(configuration.isPressed ? 0.08 : hovering ? 0.045 : 0), in: RoundedRectangle(cornerRadius: 6))
                #if os(macOS)
                .onHover { hovering = $0 }
                #endif
        }
    }
}

/// Wraps the last message of a reply so hovering anywhere over it reveals the footer below:
/// copy the whole reply as Markdown, and when it was written (like DeepSeek Harness).
private struct ReplyEnd<Content: View>: View {
    let text: String
    let at: Double?
    var durationMs: Int? = nil
    @ViewBuilder let content: Content
    /// ONECODE_TOUR_HOVER shows every footer, for screenshots that cannot hover. Touch screens always show it.
    #if os(macOS)
    @State private var hovering = ProcessInfo.processInfo.environment["ONECODE_TOUR_HOVER"] != nil
    #else
    @State private var hovering = true
    #endif
    private var metaText: String? {
        var parts = [String]()
        if let at { parts.append(ReplyStamp.stamp(at)) }
        if let ms = durationMs, ms >= 1000 { parts.append("用时 " + ActivityBlock.formatDuration(ms)) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
    var body: some View {
        // One contiguous hover container covering both the reply and the action row 10 pt below it,
        // so moving the cursor down onto the copy button never leaves the hover region or hides it.
        VStack(alignment: .leading, spacing: 10) {
            content
            HStack(spacing: 10) {
                CopyButton(label: "复制整段回复（Markdown）", size: 12) { text }
                if let meta = metaText {
                    Text(meta).font(.system(size: 11)).foregroundStyle(.tertiary).monospacedDigit()
                        .help(at.map { ReplyStamp.full.string(from: Date(timeIntervalSince1970: $0 / 1000)) } ?? "")
                }
            }
            .frame(height: 20)
            .opacity(hovering ? 1 : 0)
            .allowsHitTesting(hovering)
            .animation(.easeOut(duration: 0.12), value: hovering)
        }
        #if os(macOS)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        #endif
    }
}

/// Clean checklist view when expanding a `todo_write` / `update_plan` step (Item 3).
private struct TodoStepDetail: View {
    let text: String
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        let lines = text.split(separator: "\n").map(String.init).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        VStack(alignment: .leading, spacing: 5) {
            if lines.isEmpty {
                Text("已更新待办清单").font(.system(size: 12)).foregroundStyle(Theme.text3(scheme))
            } else {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    let done = line.hasPrefix("✓ ")
                    let active = line.hasPrefix("◌ ")
                    let clean = (done || active || line.hasPrefix("○ ")) ? String(line.dropFirst(2)) : line
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Image(systemName: done ? "checkmark.circle.fill" : active ? "circle.inset.filled" : "circle")
                            .font(.system(size: 11))
                            .foregroundStyle(done ? Theme.ok(scheme) : active ? Theme.accent(scheme) : Theme.text3(scheme))
                        Text(verbatim: clean).font(.system(size: 12.5))
                            .foregroundStyle(done ? Theme.text3(scheme) : Theme.text1(scheme))
                            .strikethrough(done)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DeskInk.processSurface(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).strokeBorder(Theme.border(scheme)) }
    }
}

/// Agent question rendered on the assistant side (Item 1): shows the question with an answered status
/// that can fold down to one compact line ("✓ 已回答：<回答内容>").
private struct QuestionCard: View {
    let agent: String
    let pairs: [Event.QuestionReply]
    @State private var folded = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.readingSize) private var readingSize
    private var answerSummary: String { pairs.map(\.answer).filter { !$0.isEmpty }.joined(separator: " / ") }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                AgentMark(agent: agent, size: 16)
                Text("\(agent) 提问").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text2(scheme))
                Spacer(minLength: 8)
                Button { withAnimation(Theme.spring) { folded.toggle() } } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "checkmark.circle.fill").font(.system(size: 10.5)).foregroundStyle(Theme.ok(scheme))
                        Text(folded && !answerSummary.isEmpty ? "已回答：\(answerSummary)" : "已回答")
                            .font(.system(size: 11.5, weight: .medium)).foregroundStyle(Theme.text2(scheme)).lineLimit(1)
                        Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                            .rotationEffect(.degrees(folded ? -90 : 0))
                    }
                    .padding(.horizontal, 8).frame(height: 22)
                    .background(Theme.ok(scheme).opacity(scheme == .dark ? 0.14 : 0.09), in: Capsule(style: .circular))
                }.buttonStyle(.plain)
            }
            if !folded {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(pairs.enumerated()), id: \.offset) { _, pair in
                        Text(verbatim: pair.question).font(.system(size: readingSize ?? 13)).foregroundStyle(Theme.text1(scheme))
                            .lineSpacing(5).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
        .frame(maxWidth: 620, alignment: .leading)
        .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous)
                .strokeBorder(Theme.border(scheme), lineWidth: 0.8)
        }
    }
}

/// Quiet right-aligned context strip tucked under the user bubble (Item 12).
private struct ContextAttachmentStrip: View {
    let events: [Event]
    @State private var open = false
    @Environment(\.colorScheme) private var scheme
    private var labels: String {
        var seen = [String]()
        for e in events where !seen.contains(e.activityLabel) { seen.append(e.activityLabel) }
        return seen.joined(separator: " · ")
    }
    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            Button { withAnimation(Theme.spring) { open.toggle() } } label: {
                HStack(spacing: 4) {
                    Image(systemName: "paperclip").font(.system(size: 10))
                    Text("附带：" + labels)
                }
                .font(.system(size: 11)).foregroundStyle(Theme.text3(scheme))
                .padding(.horizontal, 6).padding(.vertical, 2)
                .contentShape(Rectangle())
            }.buttonStyle(.plain)
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(events.enumerated()), id: \.offset) { _, e in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(e.activityLabel).font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.text2(scheme))
                            ScrollView(.vertical) {
                                Text(verbatim: e.text).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.text2(scheme))
                                    .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                            }.frame(maxHeight: 160)
                        }
                    }
                }
                .padding(10).frame(maxWidth: 540, alignment: .leading)
                .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).strokeBorder(Theme.border(scheme)))
            }
        }
    }
}

enum ReplyStamp {
    static let clock: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm"; return f }()
    static let day: DateFormatter = { let f = DateFormatter(); f.dateFormat = "M月d日 HH:mm"; return f }()
    static let dayYear: DateFormatter = { let f = DateFormatter(); f.dateFormat = "yyyy年M月d日 HH:mm"; return f }()
    static let full: DateFormatter = { let f = DateFormatter(); f.dateStyle = .full; f.timeStyle = .medium; return f }()
    static func stamp(_ ms: Double) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000), calendar = Calendar.current
        if calendar.isDateInToday(date) { return clock.string(from: date) }
        if calendar.isDateInYesterday(date) { return "昨天 " + clock.string(from: date) }
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: Date())
        return (sameYear ? day : dayYear).string(from: date)
    }
}


/// A step's status on the timeline: done, running or failed.
private struct StepNode: View {
    let status: String?
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        ZStack {
            Circle().fill(Theme.canvas(scheme)).frame(width: 14, height: 14)
            switch status {
            case "失败":
                Circle().fill(Theme.error(scheme)).frame(width: 14, height: 14)
                Image(systemName: "xmark").font(.system(size: 7, weight: .heavy)).foregroundStyle(.white)
            case "进行中":
                AccentSpinner(size: 12, lineWidth: 1.7)
            default:
                Circle().strokeBorder(Theme.borderStrong(scheme), lineWidth: 1).frame(width: 14, height: 14)
                Image(systemName: "checkmark").font(.system(size: 7, weight: .bold)).foregroundStyle(Theme.ok(scheme))
            }
        }
        .frame(width: 14, height: 14)
        .help(status == "失败" ? "调用失败" : status == "进行中" ? "进行中" : "已完成")
        .transition(.scale.combined(with: .opacity))
        .animation(Theme.spring, value: status)
    }
}

/// A finished background job, as DeepSeek Harness shows it: one quiet line that opens to the command.
private struct NoticeRow: View {
    let notice: Event.BackgroundNotice
    let at: Double?
    @State private var open = false
    @Environment(\.colorScheme) private var scheme
    private var ok: Bool { notice.status == "completed" && (notice.exitCode ?? "0") == "0" }
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(Theme.spring) { open.toggle() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: ok ? "checkmark.circle" : "exclamationmark.circle")
                        .foregroundStyle(ok ? Theme.ok(scheme) : Theme.warn(scheme))
                    Text("后台任务状态更新").foregroundStyle(Theme.text2(scheme))
                    Text(verbatim: summary).foregroundStyle(Theme.text3(scheme)).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 8)
                    if let at { Text(ReplyStamp.stamp(at)).foregroundStyle(Theme.text3(scheme)).monospacedDigit() }
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.text3(scheme))
                        .rotationEffect(.degrees(open ? 180 : 0))
                }
                .font(.system(size: 12)).padding(.horizontal, 12).frame(height: 34).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityValue(open ? "已展开" : "已收起")
            if open && !notice.command.isEmpty {
                Divider().padding(.horizontal, 12)
                Text(verbatim: "$ " + notice.command).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.text2(scheme))
                    .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.8))
        .frame(maxWidth: .infinity)
    }
    private var summary: String {
        let short = notice.job.count > 16 ? String(notice.job.prefix(13)) + "…" : notice.job
        let state = notice.status == "completed" ? "已完成" : notice.status == "failed" ? "失败" : notice.status
        return [short, state, notice.exitCode.map { "退出码 " + $0 }].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// Reasoning summaries read as prose: full rendered Markdown in the secondary colour beside a thin rule,
/// never raw asterisks or monospace log boxes.
private struct ReasoningText: View {
    let text: String
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ReasoningBlocks(blocks: Markdown.blocks(text), depth: 0)
            .textSelection(.enabled)
            .padding(.leading, 12).padding(.vertical, 3)
            .overlay(alignment: .leading) { Capsule(style: .circular).fill(Theme.border(scheme)).frame(width: 2) }
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ReasoningBlocks: View {
    let blocks: [Markdown.Block]
    let depth: Int
    @Environment(\.colorScheme) private var scheme

    private static func styled(_ raw: String, size: CGFloat = 13) -> AttributedString {
        var value = Markdown.inline(raw)
        for run in value.runs {
            guard let intent = run.inlinePresentationIntent else { continue }
            if intent.contains(.code) {
                value[run.range].font = .system(size: size - 1, design: .monospaced)
            } else if intent.contains(.stronglyEmphasized) {
                value[run.range].font = .system(size: size, weight: .semibold)
            }
        }
        return value
    }

    var body: some View {
        VStack(alignment: .leading, spacing: depth == 0 ? 7 : 4) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(_, let title):
                    Text(Self.styled(title, size: 13)).font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Theme.text1(scheme).opacity(0.88)).fixedSize(horizontal: false, vertical: true)
                case .paragraph(let body):
                    Text(Self.styled(body)).font(.system(size: 13)).foregroundStyle(Theme.text2(scheme))
                        .lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                case .list(let ordered, let start, let items):
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(items.enumerated()), id: \.offset) { n, item in
                            HStack(alignment: .top, spacing: 6) {
                                Text(ordered ? "\(start + n)." : "•").font(.system(size: 13)).foregroundStyle(Theme.text3(scheme))
                                ReasoningBlocks(blocks: item.blocks, depth: depth + 1)
                            }
                        }
                    }.padding(.leading, depth == 0 ? 4 : 8)
                case .quote(let inner):
                    ReasoningBlocks(blocks: inner, depth: depth + 1).padding(.leading, 10)
                        .overlay(alignment: .leading) { Capsule(style: .circular).fill(Theme.border(scheme)).frame(width: 2) }
                case .code(_, let code):
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(verbatim: code).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.text2(scheme))
                            .fixedSize().padding(8)
                    }.background(Theme.subtle(scheme), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                case .rule:
                    Theme.border(scheme).frame(height: 1)
                case .table(let header, _, let rows):
                    Text(verbatim: ([header] + rows).map { $0.joined(separator: " | ") }.joined(separator: "\n"))
                        .font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.text2(scheme))
                case .image(let alt, let source):
                    Text(alt.isEmpty ? source : alt).font(.system(size: 12)).foregroundStyle(Theme.text3(scheme))
                }
            }
        }
    }
}

/// A tool step: command on top (scrolls sideways by default, with a wrap toggle), and output folded
/// away by default in its own lighter section with exit status, hover copy, whole-line fold and fade.
private struct StepDetail: View {
    let step: ActivityStep
    var initiallyOpen = false
    @State private var showOutput = false
    @State private var fullOutput = false
    @State private var wrap = false
    @State private var hoverInput = false
    @State private var hoverOutput = false
    @Environment(\.colorScheme) private var scheme

    init(step: ActivityStep, initiallyOpen: Bool = false) {
        self.step = step; self.initiallyOpen = initiallyOpen
        _showOutput = State(initialValue: initiallyOpen)
    }

    private var input: (text: String, label: String)? {
        if let clean = step.cleanCommand { return ("$ " + clean, "命令") }
        if let subject = step.event.subject, !subject.contains("tools."), !subject.contains("@exec") { return (subject, "参数") }
        return nil
    }
    private var outputLines: [Substring] { step.output.split(separator: "\n", omittingEmptySubsequences: false) }
    private var failed: Bool { step.failed }
    private var outputStatus: String {
        if let code = step.exitCode { return "输出 · exit \(code)" }
        if step.status == "失败" { return "输出 · 失败" }
        if step.status == "进行中" { return "输出 · 进行中" }
        if step.status == "成功" { return "输出 · exit 0" }
        return "输出"
    }
    private var showInputActions: Bool {
        #if os(macOS)
        hoverInput || wrap
        #else
        true
        #endif
    }
    private var showOutputCopy: Bool {
        #if os(macOS)
        hoverOutput
        #else
        true
        #endif
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let workdir = step.workdir {
                HStack(spacing: 4) {
                    Image(systemName: "folder").font(.system(size: 9.5))
                    Text(verbatim: workdir).lineLimit(1).truncationMode(.middle)
                }
                .font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.text3(scheme))
                .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 0)
            }
            if let input {
                Group {
                    if wrap {
                        Text(verbatim: input.text).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.text1(scheme))
                            .lineSpacing(2).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 9)
                    } else {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(verbatim: input.text).font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.text1(scheme))
                                .lineSpacing(2).textSelection(.enabled).fixedSize().padding(.horizontal, 12).padding(.vertical, 9)
                        }
                    }
                }
                .overlay(alignment: .topTrailing) {
                    HStack(spacing: 4) {
                        Button { wrap.toggle() } label: {
                            Image(systemName: "text.word.spacing").font(.system(size: 10.5))
                                .foregroundStyle(wrap ? Theme.accent(scheme) : Theme.text3(scheme))
                                .frame(width: 22, height: 22)
                                .background(wrap ? Theme.accentSoft(scheme) : .clear, in: RoundedRectangle(cornerRadius: 5))
                        }.buttonStyle(.plain).help(wrap ? "取消自动换行（横向滚动）" : "自动换行").accessibilityLabel("自动换行")
                        CopyButton(label: "复制" + input.label) { input.text.hasPrefix("$ ") ? String(input.text.dropFirst(2)) : input.text }
                    }
                    .padding(.horizontal, 4).padding(.vertical, 2)
                    .background(DeskInk.processSurface(scheme).opacity(0.92), in: RoundedRectangle(cornerRadius: 6))
                    .padding(.top, 5).padding(.trailing, 6)
                    .opacity(showInputActions ? 1 : 0).animation(.easeOut(duration: 0.12), value: showInputActions)
                }
                #if os(macOS)
                .onHover { hoverInput = $0 }
                #endif
            }
            if !step.output.isEmpty {
                if input != nil { Theme.border(scheme).frame(height: 1) }
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 6) {
                        Button { withAnimation(Theme.spring) { showOutput.toggle() } } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold))
                                    .foregroundStyle(Theme.text3(scheme)).rotationEffect(.degrees(showOutput ? 90 : 0))
                                Text(outputStatus)
                                    .foregroundStyle(failed ? Theme.error(scheme) : step.exitCode == 0 ? Theme.ok(scheme) : Theme.text2(scheme))
                                Text("· \(outputLines.count) 行").foregroundStyle(Theme.text3(scheme)).monospacedDigit()
                                Spacer(minLength: 8)
                            }.font(.system(size: 11.5, weight: .medium)).frame(height: 28).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                        if showOutput {
                            if input == nil {
                                Button { wrap.toggle() } label: {
                                    Image(systemName: "text.word.spacing").font(.system(size: 10.5))
                                        .foregroundStyle(wrap ? Theme.accent(scheme) : Theme.text3(scheme))
                                        .frame(width: 22, height: 22)
                                        .background(wrap ? Theme.accentSoft(scheme) : .clear, in: RoundedRectangle(cornerRadius: 5))
                                }.buttonStyle(.plain).help(wrap ? "取消自动换行" : "自动换行").opacity(showOutputCopy || wrap ? 1 : 0)
                            }
                            CopyButton(label: "复制输出") { step.output }
                                .opacity(showOutputCopy ? 1 : 0).animation(.easeOut(duration: 0.12), value: showOutputCopy)
                        }
                    }.padding(.horizontal, 12)
                    if showOutput { output }
                }
                .background(scheme == .dark ? Color.black.opacity(0.18) : Color.white.opacity(0.68))
                #if os(macOS)
                .onHover { hoverOutput = $0 }
                #endif
            } else if input == nil {
                Text(step.isWaitStep ? "已等待终端输出" : "原生记录没有保存这次调用的参数或输出")
                    .font(.system(size: 12)).foregroundStyle(Theme.text3(scheme)).padding(12)
            }
            if step.event.truncated || step.results.contains(where: { $0.truncated }) {
                Text("原生记录预览已截断").font(.system(size: 11)).foregroundStyle(Theme.text3(scheme)).padding(.horizontal, 12).padding(.bottom, 8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DeskInk.processSurface(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous).strokeBorder(Theme.border(scheme)) }
    }

    /// Folded to 12 whole lines with a soft fade mask (never cuts a line in half), then the rest on request.
    private var output: some View {
        let limit = 12
        let long = outputLines.count > limit
        let shown = fullOutput || !long ? step.output : outputLines.prefix(limit).joined(separator: "\n")
        return VStack(alignment: .leading, spacing: 0) {
            Group {
                if wrap {
                    Text(verbatim: shown).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.text2(scheme))
                        .lineSpacing(2).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 8)
                } else {
                    ScrollView(.horizontal) {
                        Text(verbatim: shown).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.text2(scheme))
                            .lineSpacing(2).textSelection(.enabled).fixedSize().padding(.horizontal, 12).padding(.vertical, 8)
                    }
                }
            }
            .mask {
                if long && !fullOutput {
                    LinearGradient(stops: [.init(color: .black, location: 0.72), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
                } else { Rectangle() }
            }
            if long {
                Button(fullOutput ? "收起" : "展开剩余 \(outputLines.count - limit) 行") { withAnimation(Theme.spring) { fullOutput.toggle() } }
                    .buttonStyle(.plain).font(.system(size: 11.5, weight: .medium)).foregroundStyle(Theme.accent(scheme))
                    .padding(.horizontal, 12).padding(.bottom, 8)
            }
        }
    }
}
