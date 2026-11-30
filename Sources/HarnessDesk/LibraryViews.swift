import SwiftUI

enum DeskInk {
    #if os(macOS)
    static let jade = Color.primary
    static func shelf(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(white: 0.135) : Color(white: 0.966) }
    #else
    static let jade = Color(red: 0.26, green: 0.43, blue: 0.80)
    static func shelf(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(white: 0.139) : Color(red: 0.956, green: 0.962, blue: 0.971) }
    #endif
    static func paper(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(white: 0.105) : Color(white: 0.998) }
    static func raised(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(white: 0.18) : .white }
    static let edge = Color.primary.opacity(0.09)
}

struct AgentMark: View {
    let agent: String
    var size: CGFloat = 27
    #if os(macOS)
    private static let marks: [String: NSImage] = {
        let folder = Bundle.main.url(forResource: "AgentIcons", withExtension: nil)
            ?? Bundle.module.url(forResource: "AgentIcons", withExtension: nil, subdirectory: "Resources")
        let files = ["Codex": "chatgpt.png", "DeepSeek Harness": "deepseek.svg",
                     "Claude Code": "claude.png", "Antigravity": "antigravity.svg"]
        return files.compactMapValues { filename in
            guard let url = folder?.appendingPathComponent(filename), let image = NSImage(contentsOf: url) else { return nil }
            image.isTemplate = url.pathExtension == "svg"
            return image
        }
    }()

    var body: some View {
        Group {
            if let mark = Self.marks[agent] {
                Image(nsImage: mark)
                    .renderingMode(mark.isTemplate ? .template : .original)
                    .resizable().interpolation(.high).scaledToFit()
                    .padding(mark.isTemplate ? size * 0.08 : 0)
            } else {
                Image(systemName: "terminal").font(.system(size: size * 0.72))
            }
        }.frame(width: size, height: size).foregroundStyle(.secondary).accessibilityHidden(true)
    }
    #else
    private var symbol: String {
        switch agent {
        case "Codex": return "chevron.left.forwardslash.chevron.right"
        case "DeepSeek Harness": return "water.waves"
        case "Claude Code": return "sun.max"
        case "Antigravity": return "sparkles"
        default: return "terminal"
        }
    }
    private var color: Color {
        switch agent {
        case "Codex": return .indigo
        case "DeepSeek Harness": return .blue
        case "Claude Code": return .orange
        case "Antigravity": return .purple
        default: return DeskInk.jade
        }
    }
    var body: some View {
        Image(systemName: agent == "Claude Code" ? "sun.max.fill" : symbol)
            .font(.system(size: size * 0.45, weight: .semibold)).foregroundStyle(color)
            .frame(width: size, height: size)
            .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: size * 0.30))
            .accessibilityHidden(true)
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
    #endif
    var body: some View {
        HStack(spacing: 10) {
            #if os(macOS)
            AgentMark(agent: session.agent, size: 21)
            #else
            AgentMark(agent: session.agent)
            #endif
            VStack(alignment: .leading, spacing: 4) {
                #if os(macOS)
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    title
                    timestamp.font(.caption2).foregroundStyle(.secondary).monospacedDigit().fixedSize()
                }
                #else
                title
                #endif
                HStack(spacing: 5) {
                    if session.subagent == true { Image(systemName: "arrow.triangle.branch").accessibilityLabel("子会话") }
                    if session.archived == true { Image(systemName: "archivebox").accessibilityLabel("已归档") }
                    if !context.isEmpty { Text(verbatim: context).lineLimit(1).truncationMode(.middle) }
                    Spacer(minLength: 2)
                    #if !os(macOS)
                    timestamp
                    #endif
                }.font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }.padding(.vertical, 8).padding(.horizontal, 9)
            #if os(macOS)
            .padding(.leading, indent)
            .background(Color.primary.opacity(selected ? 0.085 : hovering ? 0.042 : 0), in: RoundedRectangle(cornerRadius: 6))
            .onHover { hovering = $0 }
            .accessibilityAddTraits(selected ? .isSelected : [])
            #else
            .padding(.vertical, 1)
            .background(selected ? DeskInk.jade.opacity(0.105) : .clear, in: RoundedRectangle(cornerRadius: 10))
            .padding(.leading, indent)
            #endif
            .contentShape(Rectangle()).accessibilityElement(children: .combine)
    }

    private var title: some View {
        Text(verbatim: session.shortTitle).font(.subheadline.weight(.medium)).lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var timestamp: some View {
        if session.updated > 0 {
            let date = Date(timeIntervalSince1970: session.updated / 1000)
            if Calendar.current.isDateInToday(date) { Text(date, style: .time) }
            else { Text(date, format: .dateTime.month().day()) }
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
                        #if os(macOS)
                        if group.mode == .agent { AgentMark(agent: group.title, size: 16) }
                        else { Image(systemName: group.mode.symbol).symbolRenderingMode(.monochrome).foregroundStyle(DeskInk.jade) }
                        #else
                        Image(systemName: group.mode.symbol).symbolRenderingMode(.monochrome).foregroundStyle(DeskInk.jade)
                        #endif
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: group.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                            if !group.detail.isEmpty { Text(verbatim: group.detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle) }
                        }
                        Spacer()
                        Text(group.items.count.formatted()).monospacedDigit().font(.caption).foregroundStyle(.secondary)
                        Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2.bold()).foregroundStyle(.secondary)
                    }.padding(.horizontal, 8).padding(.vertical, 12).contentShape(Rectangle())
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

struct SessionDetails: View {
    let machine, project, agent, status: String
    let usage: Usage?
    var info: NativeInfo? = nil
    var goal: NativeGoal? = nil
    var quota: NativeQuota? = nil
    var issue = ""
    var contextReading: SessionMetrics.Context? = nil
    private func line(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).foregroundStyle(.secondary)
            Spacer(minLength: 4)
            Text(verbatim: value).multilineTextAlignment(.trailing).textSelection(.enabled)
        }.font(.callout)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            Label("会话详情", systemImage: "sidebar.right").font(.headline)
            Divider()
            line("机器", machine)
            line("Agent", agent)
            line("项目", project.isEmpty ? "无项目" : project)
            line("连接", status)
            if let model = info?.model { line("模型", model) }
            if let effort = info?.effort { line("思考强度", effort) }
            if let goal = info?.goal ?? goal {
                Divider()
                line("目标", goal.objective); line("目标状态", goal.status)
                if let used = goal.tokensUsed { line("目标 token", used.formatted() + (goal.tokenBudget.map { " / " + $0.formatted() } ?? "")) }
            }
            if let plan = info?.plan ?? quota?.plan { line("订阅",plan) }
            if let detail = quota?.detail { line("订阅状态",detail) }
            let windows = info?.limits ?? quota?.limits ?? []
            ForEach(windows.indices,id:\.self) { i in
                let item=windows[i]
                line(item.label ?? item.windowDurationMins.map { "额度 · \($0) 分钟" } ?? "额度", "\(item.usedPercent.formatted())% 已用")
                if let reset=item.resetsAt { line("重置时间",Date(timeIntervalSince1970:Double(reset)).formatted()) }
            }
            if !issue.isEmpty { Text(issue).font(.caption).foregroundStyle(.secondary) }
            if let notes=info?.notes, !notes.isEmpty { Text(notes.joined(separator:" · ")).font(.caption).foregroundStyle(.secondary) }
            if let usage, !usage.description.isEmpty {
                Divider()
                Text("最近一次用量").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                if let prompt = usage.prompt { line("输入 token", prompt.formatted()) }
                else if let fresh = usage.fresh { line("未缓存输入", fresh.formatted()) }
                if let output = usage.output { line("输出 token", output.formatted()) }
                if let cached = usage.cached, let prompt = usage.prompt, prompt > 0, cached <= prompt {
                    line("缓存命中", (Double(cached)/Double(prompt)).formatted(.percent.precision(.fractionLength(1))))
                } else if let cached = usage.cached { line("缓存读取", cached.formatted()) }
                if let c = contextReading, let window = c.window {
                    line("上下文窗口",window.formatted())
                    if let used = c.used {
                        line(c.source == "composition" ? "按当前分项估算" : c.projected == true ? "预计下次输入" : "最近有效输入",used.formatted())
                    }
                } else if let window = info?.context?.contextWindow ?? usage.window {
                    line("上下文窗口", window.formatted())
                    if let tokens=info?.context?.pressureTokens { line("最近上下文用量",tokens.formatted()) }
                    if let estimate=info?.context?.projectedTokens { line("下次输入预计",estimate.formatted()) }
                    if info?.context?.pressureTokens == nil, let prompt=usage.prompt, window>0 { line("本次输入 / 窗口", (Double(prompt)/Double(window)).formatted(.percent.precision(.fractionLength(1)))) }
                }
                if let ttft=usage.ttftMs { line("首 token 耗时", "\(ttft.formatted()) ms") }
                if let tps=usage.tokensPerSecond { line("解码吞吐", "\(tps.formatted(.number.precision(.fractionLength(1)))) tok/s") }
                if let cost=usage.cost, let currency=usage.currency { line("会话费用（按当前单价）", "\(cost.formatted(.number.precision(.fractionLength(0...8)))) \(currency)") }
                if let unpriced=usage.unpriced, unpriced>0 { line("未计价调用",String(unpriced)) }
            }
        }.padding(22).frame(maxWidth: .infinity, alignment: .leading)
    }
}
