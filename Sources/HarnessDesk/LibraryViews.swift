import SwiftUI

enum DeskInk {
    static let jade = Color(red: 0.12, green: 0.51, blue: 0.40)
    static func paper(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(white: 0.105) : Color(red: 0.992, green: 0.989, blue: 0.980) }
    static func shelf(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(white: 0.139) : Color(red: 0.956, green: 0.953, blue: 0.938) }
    static func raised(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(white: 0.18) : .white }
    static let edge = Color.primary.opacity(0.09)
}

struct AgentMark: View {
    let agent: String
    var size: CGFloat = 27
    private var style: (String, Color) {
        switch agent {
        case "Codex": return ("chevron.left.forwardslash.chevron.right", .indigo)
        case "DeepSeek Harness": return ("water.waves", .blue)
        case "Claude Code": return ("sun.max.fill", .orange)
        case "Antigravity": return ("sparkles", .purple)
        default: return ("terminal", DeskInk.jade)
        }
    }
    var body: some View {
        Image(systemName: style.0).font(.system(size: size * 0.45, weight: .semibold))
            .foregroundStyle(style.1).frame(width: size, height: size)
            .background(style.1.opacity(0.12), in: RoundedRectangle(cornerRadius: size * 0.30))
            .accessibilityHidden(true)
    }
}

struct BrowseTabs: View {
    @Binding var mode: BrowseMode
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        HStack(spacing: 2) {
            ForEach(BrowseMode.allCases, id: \.self) { value in
                Button { mode = value } label: {
                    Label(value.rawValue, systemImage: value.symbol)
                        .font(.subheadline.weight(mode == value ? .semibold : .regular))
                        .lineLimit(1).frame(maxWidth: .infinity).padding(.vertical, 7)
                        .foregroundStyle(mode == value ? Color.primary : .secondary)
                        .background(mode == value ? DeskInk.raised(scheme) : .clear, in: RoundedRectangle(cornerRadius: 8))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityLabel(value.rawValue).accessibilityAddTraits(mode == value ? .isSelected : [])
            }
        }.padding(3).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 11))
    }
}

struct LibraryRow<Item: LibrarySession>: View {
    let session: Item
    let context: String
    var selected = false
    var body: some View {
        HStack(spacing: 10) {
            AgentMark(agent: session.agent)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: session.shortTitle).font(.subheadline.weight(.medium)).lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 5) {
                    if session.subagent == true { Image(systemName: "arrow.triangle.branch").accessibilityLabel("子会话") }
                    if session.archived == true { Image(systemName: "archivebox").accessibilityLabel("已归档") }
                    Text(verbatim: context).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 2)
                    if session.updated > 0 {
                        let date = Date(timeIntervalSince1970: session.updated / 1000)
                        if Calendar.current.isDateInToday(date) { Text(date, style: .time) }
                        else { Text(date, format: .dateTime.month().day()) }
                    }
                }.font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }.padding(.vertical, 9).padding(.horizontal, 9)
            .background(selected ? DeskInk.jade.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle()).accessibilityElement(children: .combine)
    }
}

struct LibraryGroups<Item: LibrarySession>: View {
    let groups: [LibraryGroup<Item>]
    let mode: BrowseMode
    let searching: Bool
    let machine: (Item) -> String
    let selected: (Item) -> Bool
    let open: (Item) -> Void
    @State private var opened: [LibraryGroup<Item>.Key: Bool] = [:]
    @State private var searchExpansion: [LibraryGroup<Item>.Key: Bool] = [:]
    @State private var full = Set<LibraryGroup<Item>.Key>()

    private enum ItemKind: Hashable { case heading, session(String, String, String), more, divider }
    private struct RowID: Hashable {
        let group: LibraryGroup<Item>.Key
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
        for (index, group) in groups.enumerated() {
            func append(_ kind: ItemKind, _ row: Row) {
                result.append(Entry(id: RowID(group: group.id, kind: kind), row: row))
            }
            let expanded = searching ? (searchExpansion[group.id] ?? true) : (opened[group.id] ?? (index == 0))
            append(.heading, .heading(group, expanded))
            if expanded {
                let limit = full.contains(group.id) ? group.items.count : 6
                for item in group.items.prefix(limit) {
                    append(.session(machine(item), item.agent, item.id), .session(item))
                }
                if group.items.count > 6 { append(.more, .more(group)) }
            }
            append(.divider, .divider)
        }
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
                        Image(systemName: mode.symbol).foregroundStyle(DeskInk.jade)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: group.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                            if !group.detail.isEmpty { Text(verbatim: group.detail).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle) }
                        }
                        Spacer()
                        Text(group.items.count.formatted()).monospacedDigit().font(.caption).foregroundStyle(.secondary)
                        Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2.bold()).foregroundStyle(.secondary)
                    }.padding(.horizontal, 8).padding(.vertical, 12).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityValue(expanded ? "已展开" : "已收起")
            case .session(let item):
                let detail = mode == .agent ? [machine(item), item.folderName] : mode == .project ? [item.agent] : [item.agent, item.folderName]
                Button { open(item) } label: {
                    LibraryRow(session: item, context: detail.joined(separator: " · "), selected: selected(item))
                }.buttonStyle(.plain)
            case .more(let group):
                Button(full.contains(group.id) ? "收起列表" : "查看其余 \(group.items.count - 6) 条") {
                    if !full.insert(group.id).inserted { full.remove(group.id) }
                }.buttonStyle(.plain).font(.caption.weight(.medium)).foregroundStyle(DeskInk.jade)
                    .padding(.leading, 46).padding(.vertical, 8)
            case .divider: Divider()
            }
        }
    }
}
