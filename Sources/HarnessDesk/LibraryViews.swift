import SwiftUI

/// Older names for surfaces; they now resolve to the design tokens in Theme.
enum DeskInk {
    static let jade = Theme.ink
    static func shelf(_ scheme: ColorScheme) -> Color { Theme.sidebar(scheme) }
    static func paper(_ scheme: ColorScheme) -> Color { Theme.canvas(scheme) }
    static func raised(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(red: 0.11, green: 0.125, blue: 0.16) : .white }
    static func processSurface(_ scheme: ColorScheme) -> Color { Theme.raised(scheme) }
    static let edge = Color.primary.opacity(0.09)
}

struct AgentMark: View {
    let agent: String
    var size: CGFloat = 27
    @Environment(\.colorScheme) private var scheme
    #if os(macOS)
    private static let marks: [String: NSImage] = {
        let folder = Bundle.main.url(forResource: "AgentIcons", withExtension: nil)
            ?? Bundle.module.url(forResource: "AgentIcons", withExtension: nil, subdirectory: "Resources")
        let files = ["Codex": "chatgpt.png", "DeepSeek Harness": "deepseek.svg",
                     "Claude Code": "claude.png", "Antigravity": "antigravity.png"]
        return files.compactMapValues { filename in
            folder.flatMap { NSImage(contentsOf: $0.appendingPathComponent(filename)) }
        }
    }()

    var body: some View {
        Group {
            if let mark = Self.marks[agent] {
                // Codex's knot is monochrome: render as a template so it stays crisp in both light and dark mode.
                Image(nsImage: mark)
                    .renderingMode(agent == "Codex" ? .template : .original)
                    .resizable().interpolation(.high).scaledToFit()
                    .foregroundStyle(Theme.text1(scheme))
            } else {
                Image(systemName: "terminal").font(.system(size: size * 0.72)).foregroundStyle(.secondary)
            }
        }.frame(width: size, height: size).accessibilityHidden(true)
    }
    #else
    private static let assets = ["Codex": "MarkCodex", "DeepSeek Harness": "MarkDeepSeek",
                                 "Claude Code": "MarkClaude", "Antigravity": "MarkAntigravity"]
    var body: some View {
        Group {
            if let asset = Self.assets[agent] {
                Image(asset).renderingMode(agent == "Codex" ? .template : .original)
                    .resizable().scaledToFit().foregroundStyle(Theme.text1(scheme))
            } else { Image(systemName: "terminal").foregroundStyle(.secondary) }
        }.frame(width: size, height: size).accessibilityHidden(true)
    }
    #endif
}

struct BrowseTabs: View {
    @Binding var order: BrowseOrder
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        HStack(spacing: 2) {
            ForEach(BrowseMode.allCases, id: \.self) { value in
                let position = order.levels.firstIndex(of: value)
                Button { order.toggle(value) } label: {
                    Label(value.rawValue, systemImage: position.map { "\($0 + 1).circle.fill" } ?? value.symbol)
                        .font(.subheadline.weight(position != nil ? .semibold : .regular))
                        .lineLimit(1).frame(maxWidth: .infinity).padding(.vertical, 7)
                        .foregroundStyle(position != nil ? Color.primary : .secondary)
                        .background(position != nil ? DeskInk.raised(scheme) : .clear, in: RoundedRectangle(cornerRadius: 8))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityLabel(value.rawValue).accessibilityAddTraits(position != nil ? .isSelected : [])
                    .accessibilityValue(position.map { "第 \($0 + 1) 层" } ?? "未选择")
                    .help(position.map { "第 \($0 + 1) 层" } ?? "添加到分组末尾")
            }
        }.padding(3).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 11))
    }
}

struct LibraryRow<Item: LibrarySession>: View {
    let session: Item
    let context: String
    var selected = false
    var indent: CGFloat = 0
    #if os(macOS)
    @State private var hovering = false
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        HStack(spacing: Theme.Space.s) {
            AgentMark(agent: session.agent, size: 13)
                .frame(width: 20, height: 20)
                .background(scheme == .dark ? Color.white.opacity(0.08) : Color.white, in: RoundedRectangle(cornerRadius: 5.5, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 5.5, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.6))
            Text(verbatim: session.shortTitle).font(.system(size: 13, weight: selected ? .medium : .regular)).lineLimit(1)
                .foregroundStyle(selected ? Theme.accent(scheme) : Theme.text1(scheme))
            if session.subagent == true { Image(systemName: "arrow.triangle.branch").font(.system(size: 10)).foregroundStyle(.tertiary) }
            Spacer(minLength: 4)
            timestamp.font(.system(size: 11)).foregroundStyle(Theme.text3(scheme)).monospacedDigit().fixedSize()
        }.padding(.leading, Theme.Space.s + indent).padding(.trailing, Theme.Space.s).frame(height: 30)
            .background(selected ? Theme.accentSoft(scheme) : Color.primary.opacity(hovering ? 0.045 : 0),
                        in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
            .onHover { hovering = $0 }
            .help([session.title, context].filter { !$0.isEmpty }.joined(separator: "\n"))
            .accessibilityAddTraits(selected ? .isSelected : [])
            .contentShape(Rectangle()).accessibilityElement(children: .combine)
    }
    #else
    var body: some View {
        HStack(spacing: 10) {
            AgentMark(agent: session.agent)
            VStack(alignment: .leading, spacing: 4) {
                title
                HStack(spacing: 5) {
                    if session.subagent == true { Image(systemName: "arrow.triangle.branch").accessibilityLabel("子会话") }
                    if session.archived == true { Image(systemName: "archivebox").accessibilityLabel("已归档") }
                    if !context.isEmpty { Text(verbatim: context).lineLimit(1).truncationMode(.middle) }
                    Spacer(minLength: 2)
                    timestamp
                }.font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }.padding(.vertical, 8).padding(.horizontal, 9)
            .padding(.vertical, 1)
            .background(selected ? DeskInk.jade.opacity(0.105) : .clear, in: RoundedRectangle(cornerRadius: 10))
            .padding(.leading, indent)
            .contentShape(Rectangle()).accessibilityElement(children: .combine)
    }
    private var title: some View {
        Text(verbatim: session.shortTitle).font(.subheadline.weight(.medium)).lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
    #endif

    @ViewBuilder private var timestamp: some View {
        if session.updated > 0 {
            let date = Date(timeIntervalSince1970: session.updated / 1000)
            if Calendar.current.isDateInToday(date) { Text(date, format: .dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)) }
            else { Text(date, format: .dateTime.month(.defaultDigits).day()) }
        }
    }
}

struct LibraryGroups<Item: LibrarySession>: View {
    let groups: [LibraryGroup<Item>]
    let order: BrowseOrder
    let searching: Bool
    let machine: (Item) -> String
    let selected: (Item) -> Bool
    let open: (Item) -> Void
    var pinTitle: ((Item) -> String)? = nil
    var togglePin: ((Item) -> Void)? = nil
    private typealias GroupID = [LibraryGroup<Item>.Key]
    @State private var opened: [GroupID: Bool] = [:]
    @State private var searchExpansion: [GroupID: Bool] = [:]
    @State private var full = Set<GroupID>()

    private enum ItemKind: Hashable { case heading, session(String, String, String), more, divider }
    private struct RowID: Hashable {
        let group: GroupID
        let kind: ItemKind
    }
    private enum Row {
        case heading(LibraryGroup<Item>, Bool)
        case session(Item)
        case more(LibraryGroup<Item>)
        case divider
    }
    private struct Entry: Identifiable { let id: RowID; let row: Row }

    private var entries: [Entry] {
        var result = [Entry]()
        func visit(_ nodes: [LibraryGroup<Item>]) {
            for (index, group) in nodes.enumerated() {
                func append(_ kind: ItemKind, _ row: Row) {
                    result.append(Entry(id: RowID(group: group.id, kind: kind), row: row))
                }
                let expanded = searching ? (searchExpansion[group.id] ?? true) : (opened[group.id] ?? (index == 0))
                append(.heading, .heading(group, expanded))
                if expanded {
                    if group.children.isEmpty {
                        let limit = full.contains(group.id) ? group.items.count : 6
                        for item in group.items.prefix(limit) {
                            append(.session(machine(item), item.agent, item.id), .session(item))
                        }
                        if group.items.count > 6 { append(.more, .more(group)) }
                    } else { visit(group.children) }
                }
                if group.id.count == 1 { append(.divider, .divider) }
            }
        }
        visit(groups)
        return result
    }

    var body: some View {
        ForEach(entries) { entry in
            switch entry.row {
            case .heading(let group, let expanded):
                Button {
                    if searching { searchExpansion[group.id] = !expanded } else { opened[group.id] = !expanded }
                } label: {
                    HStack(spacing: 9) {
                        if group.mode == .agent { AgentMark(agent: group.title, size: 15) }
                        else { Image(systemName: group.mode.symbol).symbolRenderingMode(.monochrome).foregroundStyle(DeskInk.jade) }
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: group.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
                            if !group.detail.isEmpty { Text(verbatim: group.detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle) }
                        }
                        Spacer()
                        Text(group.items.count.formatted()).monospacedDigit().font(.caption).foregroundStyle(.secondary)
                        Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2.bold()).foregroundStyle(.secondary)
                    }.padding(.horizontal, 8)
                    #if os(macOS)
                    .frame(minHeight: 30).padding(.vertical, 2)
                    #else
                    .padding(.vertical, 12)
                    #endif
                    .contentShape(Rectangle())
                }.buttonStyle(.plain).padding(.leading, CGFloat(group.id.count - 1) * 12).accessibilityValue(expanded ? "已展开" : "已收起")
            case .session(let item):
                let detail = [order.levels.contains(.machine) || order.levels.contains(.project) ? nil : machine(item),
                              order.levels.contains(.agent) ? nil : item.agent,
                              order.levels.contains(.project) ? nil : item.folderName].compactMap { $0 }
                Button { open(item) } label: {
                    LibraryRow(session: item, context: detail.joined(separator: " · "), selected: selected(item),
                               indent: CGFloat(entry.id.group.count - 1) * 12)
                }.buttonStyle(.plain)
                #if os(macOS)
                .contextMenu { if let pinTitle, let togglePin { Button(pinTitle(item)) { togglePin(item) } } }
                #endif
            case .more(let group):
                Button(full.contains(group.id) ? "收起列表" : "查看其余 \(group.items.count - 6) 条") {
                    if !full.insert(group.id).inserted { full.remove(group.id) }
                }.buttonStyle(.plain).font(.caption.weight(.medium)).foregroundStyle(DeskInk.jade)
                    .padding(.leading, 46 + CGFloat(group.id.count - 1) * 12).padding(.vertical, 8)
            case .divider: Divider()
            }
        }
    }
}

struct RecentSessions<Item: LibrarySession>: View {
    let sessions: [Item]
    let search: String
    let machine: (Item) -> String
    let selected: (Item) -> Bool
    let open: (Item) -> Void
    @State private var limit = 40

    private struct DayRow: Identifiable {
        let key: [String]
        let heading: String?
        let item: Item
        var id: [String] { key }
    }
    private func rows(_ matching: [Item]) -> [DayRow] {
        var previous = "", result: [DayRow] = []
        for item in matching.prefix(limit) {
            let date = Date(timeIntervalSince1970: item.updated / 1000)
            let label = Calendar.current.isDateInToday(date) ? "今天" : Calendar.current.isDateInYesterday(date) ? "昨天" : "更早"
            result.append(DayRow(key: [machine(item),item.agent,item.id], heading: label == previous ? nil : label, item: item))
            previous = label
        }
        return result
    }
    var body: some View {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let matching = sessions.filter { $0.matches(query, host: machine($0)) }
        ForEach(rows(matching)) { row in
            if let heading = row.heading {
                Text(heading).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    .padding(.horizontal, 10).padding(.top, 18).padding(.bottom, 4)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Button { open(row.item) } label: {
                LibraryRow(session: row.item, context: [row.item.agent, row.item.folderName, machine(row.item)].joined(separator: " · "),
                           selected: selected(row.item))
            }.buttonStyle(.plain)
        }
        if matching.count > limit {
            Button("显示更多会话") { limit += 40 }.buttonStyle(.plain).foregroundStyle(DeskInk.jade).padding(12)
        }
        if matching.isEmpty && !query.isEmpty {
            Label("没有匹配的会话", systemImage: "magnifyingglass").font(.callout).foregroundStyle(.secondary).padding()
        }
    }
}

/// Session inspector: identity, model, usage, quota and goal in labelled sections.
/// Shown as the right-hand inspector on Mac and as a sheet on iPhone.
struct SessionDetails: View {
    let machine, project, agent, status: String
    let usage: Usage?
    var info: NativeInfo? = nil
    var goal: NativeGoal? = nil
    var quota: NativeQuota? = nil
    var issue = ""
    var contextReading: SessionMetrics.Context? = nil
    var sessionID: String? = nil
    var metrics: SessionMetrics? = nil
    var copyText: ((String) -> Void)? = nil

    @ViewBuilder private func row(_ label: String, _ value: String, mono: Bool = false, copyable: Bool = false) -> some View {
        if value.count > 26 {
            // Long values (paths, IDs) read better on their own line than squeezed to the right.
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(label).foregroundStyle(.secondary)
                    Spacer(minLength: 4)
                    if copyable, let copyText {
                        Button { copyText(value) } label: {
                            Image(systemName: "doc.on.doc").font(.system(size: 10.5)).foregroundStyle(.tertiary)
                        }.buttonStyle(.plain).help("复制\(label)")
                    }
                }
                Text(verbatim: value).textSelection(.enabled)
                    .font(mono ? .system(.footnote, design: .monospaced) : .callout)
                    .fixedSize(horizontal: false, vertical: true)
            }.font(.callout).padding(.vertical, 2).frame(maxWidth: .infinity, alignment: .leading)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(label).foregroundStyle(.secondary)
                Spacer(minLength: 6)
                Text(verbatim: value).multilineTextAlignment(.trailing).textSelection(.enabled)
                    .font(mono ? .system(.callout, design: .monospaced) : .callout)
                    .lineLimit(2)
                if copyable, let copyText {
                    Button { copyText(value) } label: {
                        Image(systemName: "doc.on.doc").font(.system(size: 10.5)).foregroundStyle(.tertiary)
                    }.buttonStyle(.plain).help("复制\(label)")
                }
            }.font(.callout).padding(.vertical, 2)
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary).textCase(nil)
            VStack(alignment: .leading, spacing: 4) { content() }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
        }
    }

    static func effortName(_ effort: String) -> String {
        ["off": "关闭", "none": "关闭", "minimal": "最小", "low": "低", "medium": "中", "high": "高",
         "xhigh": "极高", "max": "最高", "ultra": "超高"][effort] ?? effort
    }
    private static func percent(_ value: Double) -> String { value.formatted(.percent.precision(.fractionLength(0...1))) }
    private static func compact(_ n: Int) -> String {
        for (scale, suffix) in [(1_000_000_000, "B"), (1_000_000, "M"), (1000, "K")] where n >= scale {
            return (Double(n) / Double(scale)).formatted(.number.precision(.fractionLength(0...1))) + suffix
        }
        return n.formatted()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 10) {
                AgentMark(agent: agent, size: 30)
                VStack(alignment: .leading, spacing: 2) {
                    Text(agent).font(.headline)
                    Text(status).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            section("会话") {
                row("机器", machine)
                row("项目", project.isEmpty ? "无项目" : project, mono: !project.isEmpty, copyable: !project.isEmpty)
                if let sessionID { row("会话 ID", sessionID, mono: true, copyable: true) }
            }
            if info?.model != nil || info?.effort != nil || info?.context?.contextWindow != nil {
                section("模型") {
                    if let model = info?.model { row("模型", [info?.provider, model].compactMap { $0 }.joined(separator: " / ")) }
                    if let effort = info?.effort { row("思考强度", Self.effortName(effort)) }
                    if let tier = info?.serviceTier { row("速度", tier) }
                }
            }
            if let c = contextReading, let ratio = c.ratio {
                section("上下文") {
                    HStack {
                        Text(Self.percent(ratio)).font(.title3.weight(.semibold)).monospacedDigit()
                        Spacer()
                        if let used = c.used, let window = c.window {
                            Text("\(Self.compact(used)) / \(Self.compact(window)) tok").foregroundStyle(.secondary).monospacedDigit()
                        }
                    }
                    ProgressView(value: ratio).tint(ratio > 0.85 ? .orange : Theme.ink)
                }
            } else if let window = info?.context?.contextWindow ?? usage?.window {
                section("上下文") {
                    row("上下文窗口", window.formatted() + " tok")
                    if let pressure = info?.context?.pressureTokens { row("最近上下文用量", pressure.formatted() + " tok") }
                }
            }
            if let t = metrics?.tokens, t.total != nil || t.cost != nil {
                section("用量") {
                    if let total = t.total { row("累计 Token", total.formatted()) }
                    if let hit = t.hitRatio { row("缓存命中", Self.percent(hit)) }
                    if let cost = t.cost, let currency = t.currency {
                        row("估算费用", cost.formatted(.currency(code: currency).precision(.fractionLength(2))) + ((t.unpriced ?? 0) > 0 ? "（部分未计入）" : ""))
                    }
                    if let a = metrics?.activity {
                        if let turns = a.turns { row("轮次", turns.formatted()) }
                        if let tps = a.throughput { row("输出速度", (a.throughputIsEstimate ? "≈ " : "") + tps.formatted(.number.precision(.fractionLength(0))) + " tok/s") }
                    }
                }
            } else if let usage, !usage.description.isEmpty {
                section("最近一次用量") {
                    if let prompt = usage.prompt { row("输入", prompt.formatted() + " tok") }
                    if let output = usage.output { row("输出", output.formatted() + " tok") }
                    if let cost = usage.cost, let currency = usage.currency { row("费用", cost.formatted() + " " + currency) }
                }
            }
            let windows = info?.limits ?? quota?.limits ?? []
            if !windows.isEmpty || info?.plan != nil || quota?.plan != nil {
                section("订阅额度") {
                    if let plan = info?.plan ?? quota?.plan { row("套餐", plan) }
                    ForEach(windows.indices, id: \.self) { i in
                        let w = windows[i]
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(w.label ?? w.windowDurationMins.map { $0 >= 1440 ? "\($0 / 1440) 天窗口" : $0 >= 60 ? "\($0 / 60) 小时窗口" : "\($0) 分钟窗口" } ?? "额度")
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Text("\(Int(w.usedPercent.rounded()))% 已用").monospacedDigit()
                            }.font(.callout)
                            ProgressView(value: min(1, max(0, w.usedPercent / 100))).tint(w.usedPercent > 85 ? .orange : Theme.ink)
                            if let reset = w.resetsAt {
                                Text("重置于 " + Date(timeIntervalSince1970: Double(reset)).formatted(date: .abbreviated, time: .shortened))
                                    .font(.caption).foregroundStyle(.tertiary)
                            }
                        }.padding(.vertical, 3)
                    }
                    if let detail = quota?.detail { Text(detail).font(.caption).foregroundStyle(.tertiary) }
                }
            }
            if let goal = info?.goal ?? goal {
                section("目标") {
                    Text(goal.objective).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    row("状态", goal.status)
                    if let used = goal.tokensUsed { row("已用 Token", used.formatted() + (goal.tokenBudget.map { " / " + $0.formatted() } ?? "")) }
                }
            }
            if !issue.isEmpty {
                Label(issue, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let notes = info?.notes, !notes.isEmpty {
                Text(notes.joined(separator: " · ")).font(.caption).foregroundStyle(.tertiary)
            }
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
    }
}
