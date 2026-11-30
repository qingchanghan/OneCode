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
                Button { maximized.toggle() } label: { Image(systemName: maximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right") }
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
                } label: { Image(systemName:"text.alignleft") }.menuStyle(.borderlessButton).fixedSize().help("差异上下文")
                Button { sequence += 1 } label: { Image(systemName: "arrow.clockwise") }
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
                                Divider()
                                Button { selected = selected == f.path ? nil : f.path } label: {
                                    HStack(spacing: 7) {
                                        Image(systemName: selected == f.path ? "chevron.down" : "chevron.right").font(.caption2)
                                        Image(systemName: "doc.text").foregroundStyle(.secondary)
                                        Text(verbatim: f.previous.map { $0 + " → " + f.path } ?? f.path).lineLimit(1).truncationMode(.middle)
                                        Spacer()
                                        if let a = f.added, let r = f.removed { delta(a,r) }
                                        else { Text(f.untracked == true ? "新增" : "二进制").foregroundStyle(.secondary) }
                                    }.font(.system(size: 11)).padding(.horizontal, 10).frame(minHeight: 34).contentShape(Rectangle())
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
            if !value.files.contains(where: { $0.path == selected }) { selected = value.files.first?.path }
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
                                let color: Color = line.marker == "+" ? .green : line.marker == "-" ? .red : .secondary
                                HStack(alignment: .firstTextBaseline, spacing: 5) {
                                    Text(line.old.map(String.init) ?? "").frame(width: 29, alignment: .trailing)
                                    Text(line.new.map(String.init) ?? "").frame(width: 29, alignment: .trailing)
                                    Text(line.marker.map(String.init) ?? " ").frame(width: 9)
                                    Text(verbatim: line.text).foregroundStyle(.primary).fixedSize()
                                }.font(.system(size: 11, design: .monospaced)).foregroundStyle(color)
                                    .frame(minWidth: geometry.size.width, alignment: .leading)
                                    .frame(height: 19).background(color.opacity("+-".contains(line.marker ?? " ") ? 0.13 : line.marker == "@" ? 0.08 : 0))
                            }
                        }.textSelection(.enabled)
                    }
                }.frame(height: CGFloat(rows.count)*19)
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
