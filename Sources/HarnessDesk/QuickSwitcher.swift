import SwiftUI

/// ⌘K: jump to any conversation by typing a few letters of its title, project,
/// machine or agent. Arrow keys move, Return opens, Esc closes.
struct QuickSwitcher: View {
    @ObservedObject var store: Desk
    let open: (Session) -> Void
    let close: () -> Void
    @State private var query: String

    init(store: Desk, initialQuery: String = "", open: @escaping (Session) -> Void, close: @escaping () -> Void) {
        self.store = store; self.open = open; self.close = close
        _query = State(initialValue: initialQuery)
    }
    @State private var index = 0
    @State private var lastPointer = [Int: CGPoint]()
    @FocusState private var focused: Bool
    @Environment(\.colorScheme) private var scheme

    private var results: [Session] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return Array(store.sessions.filter { !$0.isEmpty }.prefix(12)) }
        let words = q.split(separator: " ").map(String.init)
        return store.sessions.compactMap { s -> (Session, Int)? in
            let hay = [s.title, s.folder, s.machine, s.agent].joined(separator: " ").lowercased()
            guard words.allSatisfy({ hay.contains($0) }) else { return nil }
            // Title hits rank above project/machine hits; recent first within each.
            let score = s.title.lowercased().contains(q) ? 0 : s.title.lowercased().hasPrefix(words[0]) ? 1 : 2
            return (s, score)
        }.sorted { $0.1 == $1.1 ? $0.0.updated > $1.0.updated : $0.1 < $1.1 }.prefix(30).map(\.0)
    }

    var body: some View {
        let rows = results
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").font(.system(size: 16)).foregroundStyle(.secondary)
                TextField("跳转到会话…", text: $query).textFieldStyle(.plain).font(.system(size: 17)).focused($focused)
                    .onSubmit { if rows.indices.contains(index) { open(rows[index]) } }
                    .onKeyPress(.downArrow) { index = min(index + 1, max(rows.count - 1, 0)); return .handled }
                    .onKeyPress(.upArrow) { index = max(index - 1, 0); return .handled }
                    .onKeyPress(.escape) { close(); return .handled }
                Text("esc").font(.system(size: 11)).foregroundStyle(.tertiary)
                    .padding(.horizontal, 5).padding(.vertical, 2)
                    .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(Color.primary.opacity(0.15)) }
            }.padding(.horizontal, 16).frame(height: 52)
            Divider()
            ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(spacing: 1) {
                        if !query.isEmpty && rows.isEmpty {
                            Text("没有匹配「\(query)」的会话").foregroundStyle(.secondary).padding(.vertical, 24)
                        }
                        if query.isEmpty && !rows.isEmpty {
                            Text("最近").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 2)
                        }
                        ForEach(Array(rows.enumerated()), id: \.element.key) { n, s in
                            Button { open(s) } label: {
                                HStack(spacing: 10) {
                                    AgentMark(agent: s.agent, size: 18)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(verbatim: s.shortTitle).font(.system(size: 13.5)).lineLimit(1)
                                        Text(verbatim: [s.folder, s.machine].joined(separator: " · "))
                                            .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                    Spacer(minLength: 6)
                                    Text(RelativeStamp.short(s.updated)).font(.system(size: 11)).foregroundStyle(.tertiary)
                                    if n == index { Image(systemName: "return").font(.system(size: 10)).foregroundStyle(.secondary) }
                                }.padding(.horizontal, 12).frame(height: 46)
                                    .background(n == index ? Color.accentColor.opacity(scheme == .dark ? 0.25 : 0.12) : .clear,
                                                in: RoundedRectangle(cornerRadius: 8))
                                    .contentShape(Rectangle())
                            }.buttonStyle(.plain).id(n)
                                .onContinuousHover { phase in
                                    // Only real pointer movement selects; a pointer resting where the list appears does not.
                                    if case .active(let point) = phase, point != lastPointer[n] {
                                        if lastPointer[n] != nil { index = n }
                                        lastPointer[n] = point
                                    }
                                }
                        }
                    }.padding(6)
                }.frame(maxHeight: 380)
                    .onChange(of: index) { _, n in reader.scrollTo(n) }
            }
        }
        .frame(width: 600)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
        .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color.primary.opacity(0.12)) }
        .shadow(color: .black.opacity(0.25), radius: 30, y: 12)
        .onAppear { focused = true }
        .onChange(of: query) { _, _ in index = 0; lastPointer = [:] }
    }
}
