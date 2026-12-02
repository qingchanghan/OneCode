import SwiftUI

struct TranscriptView: View {
    let events: [Event]
    let start: Int
    let agent: String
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
    init(events: [Event], start: Int, agent: String, expandAll: Bool = false, highlight: Int? = nil) {
        self.events = events; self.start = start; self.agent = agent; self.highlight = highlight; self.expandAll = expandAll
        if expandAll {
            let all = Set(start..<(start + events.count))
            _expanded = State(initialValue: all); _details = State(initialValue: all)
        }
    }

    var body: some View {
        let blocks = ActivityBlock.timeline(events, start: start)
        let headed = Self.headedBlocks(blocks)
        let userSide = Self.userAttachments(blocks)
        let replies = Self.replyEnds(blocks)
        let models = Self.turnModels(blocks, headed: headed)
        let range = self.range
        ForEach(blocks) { block in
            if block.isProcess {
                VStack(alignment: .leading, spacing: 8) {
                    if headed.contains(block.id) { byline(models[block.id]) }
                    processCard(block)
                }
            } else if let event = block.events.first, let notice = event.backgroundNotice {
                NoticeRow(notice: notice, at: event.at).id("block-\(block.id)")
            } else if let event = block.events.first {
                Group {
                    if let reply = replies[block.id] {
                        ReplyEnd(text: reply.text, at: reply.at) { messageColumn(block, event, headed: headed, userSide: userSide, models: models) }
                    } else { messageColumn(block, event, headed: headed, userSide: userSide, models: models) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background {
                    if highlight == block.id {
                        // A light tint and a marker bar: findable at a glance without flooding long replies.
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

    private func byline(_ model: String?) -> some View {
        HStack(spacing: 7) {
            AgentMark(agent: agent, size: 18)
            Text(agent).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.text2(scheme))
            if let model, !model.isEmpty {
                Text(verbatim: ModelName.pretty(model)).font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.text2(scheme))
                    .padding(.horizontal, 6).frame(height: 18)
                    .background(Theme.subtle(scheme), in: RoundedRectangle(cornerRadius: Theme.Radius.chip, style: .continuous))
                    .help(model)
            }
        }
    }

    @ViewBuilder private func messageColumn(_ block: ActivityBlock, _ event: Event, headed: Set<Int>, userSide: Set<Int>, models: [Int: String] = [:]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if event.kind == "assistant" && headed.contains(block.id) { byline(models[block.id] ?? event.model) }
            MessageRow(event: event, position: block.id, fromUser: event.kind == "attachment" && userSide.contains(block.id))
        }.frame(maxWidth: .infinity, alignment: .leading)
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

    /// The last message block of each reply, with the reply's full Markdown and the time it finished.
    static func replyEnds(_ blocks: [ActivityBlock]) -> [Int: (text: String, at: Double?)] {
        var result = [Int: (text: String, at: Double?)](), texts = [String](), last: (id: Int, at: Double?)?
        func close() {
            if let last, !texts.isEmpty { result[last.id] = (texts.joined(separator: "\n\n"), last.at) }
            texts = []; last = nil
        }
        for block in blocks where !block.isProcess {
            guard let event = block.events.first else { continue }
            if event.kind == "user" { close(); continue }
            if event.kind == "assistant" { texts.append(event.text); last = (block.id, event.at) }
        }
        close()
        return result
    }

    /// Attachments that directly follow a user message belong to that message.
    static func userAttachments(_ blocks: [ActivityBlock]) -> Set<Int> {
        var result = Set<Int>(), previous: String?
        for block in blocks where !block.isProcess {
            guard let kind = block.events.first?.kind else { continue }
            if kind == "attachment" && previous == "user" { result.insert(block.id); continue }
            previous = kind
        }
        return result
    }

    /// The agent name appears once per reply, on its first message after the user spoke.
    /// The model of each turn, keyed by the block that carries the byline: the first reply that names one.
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

    /// The first block of each agent turn (tool steps or a reply) carries the agent's name,
    /// so the steps read as the agent's work rather than part of the message above.
    static func headedBlocks(_ blocks: [ActivityBlock]) -> Set<Int> {
        var result = Set<Int>(), awaiting = true
        for block in blocks {
            guard let first = block.events.first else { continue }
            if !block.isProcess && first.kind == "user" { awaiting = true; continue }
            if !block.isProcess && first.kind != "assistant" { continue }
            if awaiting { result.insert(block.id); awaiting = false }
        }
        return result
    }

    @ViewBuilder private func stepDetail(_ step: ActivityStep) -> some View {
        if step.event.activityType == "diff" { CodePanel(fenced: "diff\n" + step.event.text) }
        else if step.event.kind == "summary" { ReasoningText(text: step.event.text) }
        else { StepDetail(step: step, initiallyOpen: expandLevel >= 3) }
    }

    private func processCard(_ block: ActivityBlock) -> some View {
        let steps = ActivityStep.group(block)
        let positions = block.id..<(block.id + block.events.count)
        let open = expandAll || !expanded.isDisjoint(with: positions)
        let failed = steps.contains { $0.status == "失败" }
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(Theme.spring) {
                    if open { expanded.subtract(positions) } else { expanded.formUnion(positions) }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold))
                        .rotationEffect(.degrees(open ? 90 : 0)).frame(width: 12)
                    Text(ActivityStep.summary(steps)).lineLimit(1)
                    if failed { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Theme.error(scheme)).font(.system(size: 11)) }
                    else if steps.contains(where: { $0.status == "进行中" }) { AccentSpinner(size: 11, lineWidth: 1.6) }
                    if let duration = block.durationText {
                        Text("·").foregroundStyle(.tertiary)
                        Text(duration).monospacedDigit()
                    }
                    Spacer(minLength: 0)
                }.font(.system(size: 12.5)).foregroundStyle(.secondary)
                    .padding(.vertical, 5).padding(.horizontal, 6).contentShape(Rectangle())
            }.buttonStyle(ProcessRowStyle()).accessibilityValue(open ? "已展开" : "已收起")
            if open {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(steps) { step in
                        let visible = expandLevel >= 2 || details.contains(step.id)
                        Button {
                            withAnimation(Theme.spring) { if !details.insert(step.id).inserted { details.remove(step.id) } }
                        } label: {
                            HStack(spacing: 7) {
                                StepNode(status: step.status)
                                Image(systemName: step.symbol).font(.system(size: 11)).frame(width: 14).foregroundStyle(Theme.text3(scheme))
                                if let name = step.name {
                                    Text(verbatim: name).font(.system(size: 11.5, design: .monospaced)).foregroundStyle(.tertiary)
                                        .lineLimit(1).layoutPriority(1)
                                }
                                if step.name == nil || step.title != step.name {
                                    Text(verbatim: step.title).font(.system(size: 12.5)).foregroundStyle(.primary.opacity(0.78))
                                        .lineLimit(1).truncationMode(.tail)
                                }
                                Spacer(minLength: 0)
                            }.padding(.vertical, 4).padding(.horizontal, 6).contentShape(Rectangle())
                        }.buttonStyle(ProcessRowStyle()).accessibilityValue(visible ? "已展开" : "已收起")
                        if visible { stepDetail(step).padding(.leading, 50).padding(.bottom, 6).transition(.opacity) }
                    }
                }.padding(.leading, 6)
                    // The timeline: one line threading every step's status node.
                    .background(alignment: .leading) {
                        Capsule(style: .circular).fill(Theme.border(scheme)).frame(width: 2).padding(.leading, 18).padding(.vertical, 12)
                    }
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
    @ViewBuilder let content: Content
    /// ONECODE_TOUR_HOVER shows every footer, for screenshots that cannot hover. Touch screens always show it.
    #if os(macOS)
    @State private var hovering = ProcessInfo.processInfo.environment["ONECODE_TOUR_HOVER"] != nil
    #else
    @State private var hovering = true
    #endif
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            content
            HStack(spacing: 10) {
                CopyButton(label: "复制整段回复（Markdown）", size: 12) { text }
                if let at {
                    Text(ReplyStamp.stamp(at)).font(.system(size: 11)).foregroundStyle(.tertiary).monospacedDigit()
                        .help(ReplyStamp.full.string(from: Date(timeIntervalSince1970: at / 1000)))
                }
            }
            .frame(height: 20)
            .opacity(hovering ? 1 : 0)
            .animation(.easeOut(duration: 0.12), value: hovering)
        }
        #if os(macOS)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        #endif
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
        if let command = step.event.command { return ("$ " + command, "命令") }
        if let subject = step.event.subject { return (subject, "参数") }
        return nil
    }
    private var outputLines: [Substring] { step.output.split(separator: "\n", omittingEmptySubsequences: false) }
    private var failed: Bool { step.status == "失败" || (step.exitCode.map { $0 != 0 } ?? false) }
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
                Text("原生记录没有保存这次调用的参数或输出").font(.system(size: 12)).foregroundStyle(Theme.text3(scheme)).padding(12)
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
