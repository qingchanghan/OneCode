import SwiftUI

private enum ChangeScope: String, CaseIterable {
    case working = "工作区", staged = "暂存区", branch = "分支"
    var argument: String {
        switch self { case .working: return "working"; case .staged: return "staged"; case .branch: return "branch" }
    }
}

private struct ChangeFile: Decodable, Identifiable {
    let path: String
    let previous: String?
    let added, removed: Int?
    let binary, untracked: Bool?
    var id: String { path }
}

private struct ChangeIndex: Decodable {
    let branch: String
    let bases: [String]
    let base, note: String?
    let files: [ChangeFile]
}

private struct ChangePatch: Decodable { let patch: String; let truncated: Bool }

struct PatchLine: Identifiable {
    let id: Int
    let text: String
    let old, new: Int?
    let marker: Character?

    static func read(_ patch: String) -> [Self] {
        var old: Int?, new: Int?
        return patch.components(separatedBy: "\n").enumerated().compactMap { index, text in
            if text.hasPrefix("@@ ") {
                let parts = text.split(separator: " ")
                func start(_ s: Substring) -> Int? { Int(s.dropFirst().prefix { $0.isNumber }) }
                if parts.count >= 4 { old = start(parts[1]); new = start(parts[2]) }
                return Self(id: index, text: text, old: nil, new: nil, marker: "@")
            }
            if old != nil, let c = text.first, ["+", "-", " "].contains(c) {
                let line = Self(id: index, text: String(text.dropFirst()), old: c == "+" ? nil : old,
                                new: c == "-" ? nil : new, marker: c)
                if c != "+" { old = old.map { $0 + 1 } }
                if c != "-" { new = new.map { $0 + 1 } }
                return line
            }
            if text.isEmpty || text.hasPrefix("diff --git ") || text.hasPrefix("index ") ||
                text.hasPrefix("--- ") || text.hasPrefix("+++ ") { return nil }
            return Self(id: index, text: text, old: nil, new: nil, marker: nil)
        }
    }
}

struct ChangesPane: View {
    let session: Session
    @Binding var maximized: Bool
    let reserveControls: Bool
    let close: () -> Void
    @State private var scope: ChangeScope = .working
    @State private var base = ""
    @State private var sequence = 0
    @State private var index: ChangeIndex?
    @State private var selected: String?
    @State private var context = 3
    @State private var issue = ""
    @State private var loading = true
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Label("变更", systemImage: "square.split.2x1").font(.headline)
                Spacer()
                Button { maximized.toggle() } label: { Image(systemName: maximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right") }.accessibilityLabel(maximized ? "还原变更面板" : "放大变更面板")
                    .help(maximized ? "恢复分栏" : "展开变更页面")
                Button(action: close) { Image(systemName: "xmark") }.help("关闭变更")
            }.buttonStyle(ChromeIconStyle()).padding(.leading,reserveControls ? MacChrome.windowControlsInset : 12).padding(.trailing,12).frame(height: MacChrome.barHeight)
            Divider()
            HStack(spacing: 9) {
                Menu(scope.rawValue) {
                    ForEach(ChangeScope.allCases, id: \.self) { s in Button(s.rawValue) { scope = s } }
                }.fixedSize()
                if let index {
                    Text(index.branch).lineLimit(1).truncationMode(.middle)
                    if scope == .branch, !index.bases.isEmpty {
                        Image(systemName: "arrow.right").foregroundStyle(.secondary)
                        Menu {
                            ForEach(index.bases, id: \.self) { ref in Button(short(ref)) { base = ref } }
                        } label: { Text(short(index.base ?? base)).lineLimit(1) }
                    }
                }
                Spacer(minLength: 0)
                Menu {
                    Picker("差异上下文",selection:$context) {
                        Text("3 行上下文").tag(3); Text("20 行上下文").tag(20); Text("展开文件上下文").tag(10000)
                    }
                } label: { Image(systemName:"text.alignleft") }.accessibilityLabel("差异上下文").menuStyle(.borderlessButton).fixedSize().help("差异上下文")
                Button { sequence += 1 } label: { Image(systemName: "arrow.clockwise") }.accessibilityLabel("刷新变更")
                    .buttonStyle(ChromeIconStyle()).help("刷新变更")
            }.font(.system(size: 11)).padding(.horizontal, 10).frame(height: 38)
            Divider()
            if loading { ProgressView().controlSize(.small).padding() }
            else if !issue.isEmpty { Text(issue).foregroundStyle(.secondary).padding().textSelection(.enabled) }
            else if let index {
                if index.files.isEmpty {
                    VStack(spacing: 9) {
                        Image(systemName: "checkmark.circle").font(.title3)
                        Text(index.note ?? "当前比较范围没有变更")
                    }.foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    HStack {
                        Text("\(index.files.count) 个文件")
                        Spacer()
                        delta(index.files.compactMap(\.added).reduce(0,+), index.files.compactMap(\.removed).reduce(0,+))
                        let pending = index.files.filter { $0.untracked == true }.count
                        if pending > 0 { Text("· \(pending) 个未跟踪") }
                    }.font(.caption).foregroundStyle(.secondary).padding(.horizontal,12).padding(.vertical,8)
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(index.files) { f in
                                Divider().opacity(0.5)
                                Button { selected = selected == f.path ? nil : f.path } label: {
                                    HStack(spacing: 7) {
                                        Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold)).foregroundStyle(.tertiary)
                                            .rotationEffect(.degrees(selected == f.path ? 90 : 0))
                                        statusBadge(f)
                                        let parts = Self.split(f.path)
                                        HStack(spacing: 5) {
                                            Text(verbatim: parts.name).font(.system(size: 12, weight: .medium)).lineLimit(1).truncationMode(.middle).layoutPriority(1)
                                            if let previous = f.previous {
                                                Text(verbatim: "← " + Self.split(previous).name).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                                            }
                                            if !parts.folder.isEmpty {
                                                Text(verbatim: parts.folder).font(.system(size: 11)).foregroundStyle(.tertiary)
                                                    .lineLimit(1).truncationMode(.head)
                                            }
                                        }
                                        Spacer(minLength: 6)
                                        if let a = f.added, let r = f.removed { delta(a,r) }
                                        else if f.binary == true { Text("二进制").foregroundStyle(.tertiary) }
                                    }.font(.system(size: 11)).padding(.horizontal, 10).frame(minHeight: 32)
                                        .background(selected == f.path ? Color.primary.opacity(0.05) : .clear)
                                        .contentShape(Rectangle())
                                }.buttonStyle(.plain).help(f.path)
                                if selected == f.path { FilePatch(arguments: args + ["--file", f.path, "--context",String(context)]).id([scope.argument,base,f.path,String(sequence),String(context)]) }
                            }
                        }
                    }
                }
            }
            Spacer(minLength: 0)
        }.background(DeskInk.paper(scheme))
            .task(id: [session.key,scope.argument,base,String(sequence)]) { await reload() }
    }

    private var args: [String] {
        ["--host",session.host,"changes",session.project,scope.argument] + (scope == .branch && !base.isEmpty ? ["--base",base] : [])
    }
    static func split(_ path: String) -> (name: String, folder: String) {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        guard let slash = trimmed.lastIndex(of: "/") else { return (path, "") }
        return (String(trimmed[trimmed.index(after: slash)...]) + (path.hasSuffix("/") ? "/" : ""), String(trimmed[..<slash]))
    }
    /// One-letter Git status, coloured like most editors.
    private func statusBadge(_ f: ChangeFile) -> some View {
        let (letter, color): (String, Color) = f.untracked == true ? ("U", .green) : f.previous != nil ? ("R", Theme.ink)
            : (f.added ?? 0) > 0 && f.removed == 0 && f.binary != true ? ("A", .green) : (f.added == 0 && (f.removed ?? 0) > 0) ? ("D", .red) : ("M", .orange)
        return Text(letter).font(.system(size: 10, weight: .bold, design: .monospaced)).foregroundStyle(color)
            .frame(width: 16, height: 16).background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 4))
            .help(["U": "未跟踪", "R": "重命名", "A": "新增", "D": "删除", "M": "修改"][letter] ?? "")
    }
    private func short(_ ref: String) -> String { ref.replacingOccurrences(of: "^refs/(heads|remotes)/", with: "", options: .regularExpression) }
    private func delta(_ a: Int, _ r: Int) -> some View {
        HStack(spacing: 5) { Text("+\(a)").foregroundStyle(.green); Text("−\(r)").foregroundStyle(.red) }.monospacedDigit()
    }
    @MainActor private func reload() async {
        loading = true; issue = ""
        do {
            let value: ChangeIndex = try await Worker.call(args)
            guard !Task.isCancelled else { return }
            index = value
            if !value.files.contains(where: { $0.path == selected }) {
                selected = (value.files.first { !$0.path.hasSuffix("/") && $0.binary != true } ?? value.files.first)?.path
            }
        } catch {
            guard !Task.isCancelled else { return }
            issue = error.localizedDescription; index = nil
        }
        loading = false
    }
}

private struct FilePatch: View {
    let arguments: [String]
    @State private var rows = [PatchLine]()
    @State private var truncated = false
    @State private var issue = ""
    @State private var loading = true
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if loading { ProgressView().controlSize(.small).padding(8) }
            else if !issue.isEmpty { Text(issue).font(.caption).padding(8) }
            else if rows.isEmpty { Text("没有文本差异").font(.caption).padding(8) }
            else if rows.allSatisfy({ $0.marker == nil }) {
                Text(verbatim: rows.map(\.text).joined(separator: "\n")).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 12).padding(.vertical, 8)
            }
            else {
                GeometryReader { geometry in
                    ScrollView(.horizontal) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(rows) { line in
                                if line.marker == "@" {
                                    // Hunk header: show only the enclosing function, quietly.
                                    let context = line.text.components(separatedBy: "@@").last?.trimmingCharacters(in: .whitespaces) ?? ""
                                    HStack(spacing: 6) {
                                        Image(systemName: "ellipsis").font(.system(size: 9)).frame(width: 63)
                                        Text(verbatim: context.isEmpty ? line.text : context).fixedSize()
                                    }.font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary)
                                        .frame(minWidth: geometry.size.width, alignment: .leading)
                                        .frame(height: 22).background(Theme.ink.opacity(0.07))
                                } else {
                                    let color: Color = line.marker == "+" ? .green : line.marker == "-" ? .red : .secondary
                                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                                        Text(line.old.map(String.init) ?? "").frame(width: 29, alignment: .trailing).foregroundStyle(.tertiary)
                                        Text(line.new.map(String.init) ?? "").frame(width: 29, alignment: .trailing).foregroundStyle(.tertiary)
                                        Text(line.marker.map(String.init) ?? " ").frame(width: 9).foregroundStyle(color)
                                        Text(verbatim: line.text).foregroundStyle(.primary).fixedSize()
                                    }.font(.system(size: 11, design: .monospaced))
                                        .frame(minWidth: geometry.size.width, alignment: .leading)
                                        .frame(height: 19).background(color.opacity("+-".contains(line.marker ?? " ") ? 0.11 : 0))
                                }
                            }
                        }.textSelection(.enabled)
                    }
                }.frame(height: rows.reduce(0) { $0 + ($1.marker == "@" ? 22 : 19) })
                if truncated { Text("已显示差异预览，后续内容已截断").font(.caption).foregroundStyle(.secondary).padding(6) }
            }
        }.task {
            do {
                let result: ChangePatch = try await Worker.call(arguments)
                guard !Task.isCancelled else { return }
                rows = PatchLine.read(result.patch); truncated = result.truncated
            } catch { issue = error.localizedDescription }
            loading = false
        }
    }
}
