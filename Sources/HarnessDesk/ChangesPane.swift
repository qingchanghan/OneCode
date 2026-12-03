import AppKit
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
    let errorKind, checkedPath: String?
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
    @State private var userPickedScope = false
    @State private var autoSwitchedBranch = false
    @State private var skipNextReload = false
    @State private var base = ""
    @State private var sequence = 0
    @State private var index: ChangeIndex?
    @State private var selected: String?
    @State private var context = 3
    @State private var issue = ""
    @State private var loading = true
    @State private var relocatedPath: String? = nil
    @State private var pickingRemoteFolder = false
    @Environment(\.colorScheme) private var scheme

    private var activeProject: String { relocatedPath ?? session.project }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Label("变更", systemImage: "square.split.2x1").font(.headline)
                Spacer()
                Button { maximized.toggle() } label: {
                    Image(systemName: maximized ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                }
                .accessibilityLabel(maximized ? "还原变更面板" : "放大变更面板")
                .help(maximized ? "恢复分栏" : "展开变更页面")
                Button(action: close) { Image(systemName: "xmark") }.help("关闭变更")
            }
            .buttonStyle(ChromeIconStyle())
            .padding(.leading, reserveControls ? MacChrome.windowControlsInset : 12)
            .padding(.trailing, 12).frame(height: MacChrome.barHeight)
            Divider()
            HStack(spacing: 9) {
                Menu(scope.rawValue) {
                    ForEach(ChangeScope.allCases, id: \.self) { s in
                        Button(s.rawValue) { userPickedScope = true; autoSwitchedBranch = false; scope = s }
                    }
                }.fixedSize()
                if let index {
                    Text(verbatim: index.branch).lineLimit(1).truncationMode(.middle)
                    if scope == .branch, !index.bases.isEmpty {
                        Image(systemName: "arrow.right").foregroundStyle(.secondary)
                        Menu {
                            ForEach(index.bases.prefix(40), id: \.self) { ref in Button(short(ref)) { base = ref } }
                        } label: { Text(short(index.base ?? base)).lineLimit(1) }
                    }
                }
                Spacer(minLength: 0)
                Menu {
                    Picker("差异上下文", selection: $context) {
                        Text("3 行上下文").tag(3); Text("20 行上下文").tag(20); Text("展开文件上下文").tag(10000)
                    }
                } label: { Image(systemName: "text.alignleft") }
                .accessibilityLabel("差异上下文").menuStyle(.borderlessButton).fixedSize().help("差异上下文")
                Button { sequence += 1 } label: { Image(systemName: "arrow.clockwise") }
                    .accessibilityLabel("刷新变更").buttonStyle(ChromeIconStyle()).help("刷新变更")
            }.font(.system(size: 11)).padding(.horizontal, 10).frame(height: 38)
            Divider()
            if loading {
                VStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在读取变更…").font(.system(size: 12)).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if !issue.isEmpty {
                errorState(kind: "git_error", message: issue, path: activeProject)
            } else if let index, let errKind = index.errorKind {
                errorState(kind: errKind, message: index.note ?? "无法读取此工作区", path: index.checkedPath ?? activeProject)
            } else if let index {
                if index.files.isEmpty {
                    VStack(spacing: 9) {
                        Image(systemName: "checkmark.circle").font(.title3)
                        Text(index.note ?? "工作区与分支均无变更").font(.system(size: 12.5))
                        if !index.branch.isEmpty {
                            Text("当前分支：\(index.branch)" + (index.base.map { " · 基准 \(short($0))" } ?? ""))
                                .font(.system(size: 11)).foregroundStyle(.tertiary)
                        }
                    }.foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    if autoSwitchedBranch {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.triangle.branch").font(.system(size: 10.5))
                            Text("工作区干净，已自动显示分支相对 \(short(index.base ?? "")) 的变更")
                                .font(.system(size: 11)).lineLimit(1).truncationMode(.middle)
                            Spacer()
                        }
                        .foregroundStyle(Theme.accent(scheme))
                        .padding(.horizontal, 12).padding(.vertical, 6)
                        .background(Theme.accentSoft(scheme))
                        Divider()
                    }
                    HStack {
                        Text("\(index.files.count) 个文件")
                        if let note = index.note { Text("· \(note)").foregroundStyle(.tertiary).lineLimit(1) }
                        Spacer()
                        delta(index.files.compactMap(\.added).reduce(0, +), index.files.compactMap(\.removed).reduce(0, +))
                        let pending = index.files.filter { $0.untracked == true }.count
                        if pending > 0 { Text("· \(pending) 个未跟踪") }
                    }.font(.caption).foregroundStyle(.secondary).padding(.horizontal, 12).padding(.vertical, 8)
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
                                        if let a = f.added, let r = f.removed { delta(a, r) }
                                        else if f.binary == true { Text("二进制").foregroundStyle(.tertiary) }
                                    }.font(.system(size: 11)).padding(.horizontal, 10).frame(minHeight: 32)
                                        .background(selected == f.path ? Color.primary.opacity(0.05) : .clear)
                                        .contentShape(Rectangle())
                                }.buttonStyle(.plain).help(f.path)
                                if selected == f.path {
                                    FilePatch(arguments: args(for: scope) + ["--file", f.path, "--context", String(context)])
                                        .id([scope.argument, base, f.path, String(sequence), String(context)])
                                }
                            }
                        }
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .background(DeskInk.paper(scheme))
        .onChange(of: session.key) { _, _ in
            userPickedScope = false; autoSwitchedBranch = false; scope = .working; base = ""; selected = nil; relocatedPath = nil
        }
        .sheet(isPresented: $pickingRemoteFolder) {
            RemoteFolderPicker(host: session.host, initial: activeProject) { picked in
                relocatedPath = picked; pickingRemoteFolder = false; userPickedScope = false; scope = .working; sequence += 1
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .oneCodeTour)) { note in
            if note.userInfo?["command"] as? String == "selectChange",
               let q = note.userInfo?["argument"] as? String,
               let match = index?.files.first(where: { $0.path.localizedCaseInsensitiveContains(q) }) {
                selected = match.path
            }
        }
        .task(id: [session.key, activeProject, scope.argument, base, String(sequence)]) { await reload() }
    }

    @ViewBuilder private func errorState(kind: String, message: String, path: String) -> some View {
        let symbol = kind == "missing" ? "folder.badge.minus" : kind == "not_git" ? "folder" : "exclamationmark.triangle"
        VStack(spacing: 10) {
            Image(systemName: symbol).font(.system(size: 24)).foregroundStyle(.secondary)
            Text(verbatim: message).font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.text1(scheme))
                .multilineTextAlignment(.center).padding(.horizontal, 20)
            if !path.isEmpty {
                Text(verbatim: path).font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Theme.text3(scheme)).textSelection(.enabled)
                    .multilineTextAlignment(.center).padding(.horizontal, 20)
            }
            HStack(spacing: 10) {
                if kind == "missing" {
                    Button("重新定位目录…") { relocateDirectory() }.controlSize(.small)
                    if !path.isEmpty { Button("复制路径") { Clipboard.copy(path) }.controlSize(.small) }
                } else if kind == "not_git" {
                    if session.host == "local", !path.isEmpty {
                        Button("在访达中打开") { NSWorkspace.shared.open(URL(fileURLWithPath: path)) }.controlSize(.small)
                    }
                    Button("选择其他目录…") { relocateDirectory() }.controlSize(.small)
                } else {
                    Button("重试") { sequence += 1 }.controlSize(.small)
                    Button("重新定位目录…") { relocateDirectory() }.controlSize(.small)
                }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func relocateDirectory() {
        if session.host == "local" {
            let panel = NSOpenPanel()
            panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
            if panel.runModal() == .OK, let url = panel.url {
                relocatedPath = url.path; userPickedScope = false; scope = .working; sequence += 1
            }
        } else {
            pickingRemoteFolder = true
        }
    }

    private func args(for target: ChangeScope) -> [String] {
        ["--host", session.host, "changes", activeProject, target.argument] + (target == .branch && !base.isEmpty ? ["--base", base] : [])
    }

    static func split(_ path: String) -> (name: String, folder: String) {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        guard let slash = trimmed.lastIndex(of: "/") else { return (path, "") }
        return (String(trimmed[trimmed.index(after: slash)...]) + (path.hasSuffix("/") ? "/" : ""), String(trimmed[..<slash]))
    }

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
        if skipNextReload { skipNextReload = false; return }
        loading = true; issue = ""
        do {
            let value: ChangeIndex = try await Worker.call(args(for: scope))
            guard !Task.isCancelled else { return }
            // Feature branches often have clean working trees (or only untracked worktree/cache dirs);
            // auto-check branch diff once on initial open so the pane shows the branch's real changes.
            let noRealWorking = value.errorKind == nil && (value.files.isEmpty || value.files.allSatisfy { $0.path.hasSuffix("/") })
            if scope == .working && noRealWorking && !userPickedScope && !value.bases.isEmpty {
                if let branchVal: ChangeIndex = try? await Worker.call(args(for: .branch)),
                   !Task.isCancelled, !branchVal.files.isEmpty {
                    autoSwitchedBranch = true
                    skipNextReload = true
                    index = branchVal
                    scope = .branch
                    pickInitialFile(in: branchVal.files)
                    loading = false
                    return
                }
            }
            index = value
            if !value.files.contains(where: { $0.path == selected }) {
                pickInitialFile(in: value.files)
            }
        } catch {
            guard !Task.isCancelled else { return }
            issue = error.localizedDescription; index = nil
        }
        loading = false
    }

    private func pickInitialFile(in files: [ChangeFile]) {
        // Auto-expand the first text file (skipping binary/directory entries) so the pane is immediately useful.
        selected = files.first { !$0.path.hasSuffix("/") && $0.binary != true }?.path
    }
}

private struct FilePatch: View {
    let arguments: [String]
    @State private var rows = [PatchLine]()
    @State private var truncated = false
    @State private var issue = ""
    @State private var loading = true
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if loading {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("加载差异…").font(.caption).foregroundStyle(.secondary)
                }.padding(10)
            } else if !issue.isEmpty {
                Text(verbatim: issue).font(.caption).foregroundStyle(.secondary).padding(10).textSelection(.enabled)
            } else if rows.isEmpty {
                Text("没有文本差异").font(.caption).foregroundStyle(.secondary).padding(10)
            } else if rows.allSatisfy({ $0.marker == nil }) {
                Text(verbatim: rows.map(\.text).joined(separator: "\n")).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 12).padding(.vertical, 8)
            } else {
                // Single native AppKit NSTextView instead of thousands of SwiftUI Text views:
                // renders 2,000 lines in < 5 ms with zero main-thread freeze.
                let natural = CGFloat(rows.count) * 18.5 + 16
                DiffTextView(rows: rows, dark: scheme == .dark)
                    .frame(height: min(max(64, natural), 520))
                if truncated {
                    Text("已显示前 2,000 行差异预览，后续内容已截断").font(.caption).foregroundStyle(.secondary)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                }
            }
        }.task {
            do {
                let result: ChangePatch = try await Worker.call(arguments)
                guard !Task.isCancelled else { return }
                let parsed = await Task.detached(priority: .userInitiated) { PatchLine.read(result.patch) }.value
                guard !Task.isCancelled else { return }
                rows = parsed; truncated = result.truncated
            } catch {
                if !Task.isCancelled { issue = error.localizedDescription }
            }
            loading = false
        }
    }
}

/// Fast native AppKit diff viewer: one NSScrollView + NSTextView draws line-level green/red/hunk tints
/// directly in `drawBackground(in:)`, eliminating the multi-second freeze of creating thousands of SwiftUI Text views.
private struct DiffTextView: NSViewRepresentable {
    let rows: [PatchLine]
    let dark: Bool

    private static let lineTintKey = NSAttributedString.Key("OneCodeDiffLineTint")

    final class ScrollContainer: NSScrollView {
        var contentWidth: CGFloat = 600
        var contentHeight: CGFloat = 100
        override func layout() {
            super.layout()
            syncDocumentFrame()
        }
        func syncDocumentFrame() {
            guard let tv = documentView else { return }
            let w = max(contentWidth, contentSize.width)
            let h = max(contentHeight, contentSize.height)
            if abs(tv.frame.width - w) > 0.5 || abs(tv.frame.height - h) > 0.5 {
                tv.setFrameSize(NSSize(width: w, height: h))
            }
        }
    }

    final class TextView: NSTextView {
        override func drawBackground(in rect: NSRect) {
            super.drawBackground(in: rect)
            guard let storage = textStorage, let layout = layoutManager, let container = textContainer, storage.length > 0 else { return }
            let visibleGlyphs = layout.glyphRange(forBoundingRect: rect, in: container)
            let visibleChars = layout.characterRange(forGlyphRange: visibleGlyphs, actualGlyphRange: nil)
            guard visibleChars.length > 0 else { return }
            let fullWidth = max(bounds.width, visibleRect.maxX)
            storage.enumerateAttribute(DiffTextView.lineTintKey, in: visibleChars) { val, range, _ in
                guard let color = val as? NSColor else { return }
                let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
                guard glyphs.location != NSNotFound, glyphs.length > 0 else { return }
                let box = layout.boundingRect(forGlyphRange: glyphs, in: container)
                    .offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
                color.setFill()
                NSRect(x: 0, y: box.minY, width: fullWidth, height: box.height).fill()
            }
        }
    }

    func makeNSView(context: Context) -> ScrollContainer {
        let scroll = ScrollContainer(frame: NSRect(x: 0, y: 0, width: 600, height: 240))
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        let tv = TextView(frame: NSRect(x: 0, y: 0, width: 600, height: 240))
        tv.isEditable = false
        tv.isSelectable = true
        tv.drawsBackground = false
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = true
        tv.minSize = NSSize(width: 400, height: 0)
        tv.textContainerInset = NSSize(width: 8, height: 6)
        tv.textContainer?.widthTracksTextView = false
        tv.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        scroll.documentView = tv
        context.coordinator.lastCount = rows.count
        context.coordinator.lastDark = dark
        populate(tv, in: scroll)
        return scroll
    }

    func updateNSView(_ scroll: ScrollContainer, context: Context) {
        guard let tv = scroll.documentView as? TextView else { return }
        if context.coordinator.lastCount != rows.count || context.coordinator.lastDark != dark {
            context.coordinator.lastCount = rows.count
            context.coordinator.lastDark = dark
            populate(tv, in: scroll)
        } else {
            scroll.syncDocumentFrame()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    final class Coordinator { var lastCount = -1; var lastDark = false }

    private func populate(_ tv: TextView, in scroll: ScrollContainer) {
        let font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        let hunkFont = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .medium)
        let para = NSMutableParagraphStyle(); para.lineSpacing = 3
        let addTint = NSColor.systemGreen.withAlphaComponent(dark ? 0.16 : 0.11)
        let delTint = NSColor.systemRed.withAlphaComponent(dark ? 0.16 : 0.11)
        let hunkTint = Theme.inkNS.withAlphaComponent(dark ? 0.14 : 0.08)
        let numColor = NSColor.tertiaryLabelColor
        let bodyColor = NSColor.labelColor

        let out = NSMutableAttributedString()
        for (i, line) in rows.enumerated() {
            let nl = i < rows.count - 1 ? "\n" : ""
            if line.marker == "@" {
                let ctx = line.text.components(separatedBy: "@@").last?.trimmingCharacters(in: .whitespaces) ?? ""
                let shown = "  ···   " + (ctx.isEmpty ? line.text : ctx) + nl
                out.append(NSAttributedString(string: shown, attributes: [
                    .font: hunkFont, .foregroundColor: NSColor.secondaryLabelColor,
                    .paragraphStyle: para, Self.lineTintKey: hunkTint
                ]))
            } else {
                let oStr = line.old.map { String(format: "%4d", $0) } ?? "    "
                let nStr = line.new.map { String(format: "%4d", $0) } ?? "    "
                let mark = line.marker ?? " "
                let markColor: NSColor = mark == "+" ? .systemGreen : mark == "-" ? .systemRed : .secondaryLabelColor
                let tint: NSColor? = mark == "+" ? addTint : mark == "-" ? delTint : nil
                var baseAttrs: [NSAttributedString.Key: Any] = [.font: font, .paragraphStyle: para]
                if let tint { baseAttrs[Self.lineTintKey] = tint }

                var numAttrs = baseAttrs; numAttrs[.foregroundColor] = numColor
                out.append(NSAttributedString(string: "\(oStr) \(nStr) ", attributes: numAttrs))

                var mAttrs = baseAttrs; mAttrs[.foregroundColor] = markColor
                out.append(NSAttributedString(string: "\(mark) ", attributes: mAttrs))

                var textAttrs = baseAttrs; textAttrs[.foregroundColor] = bodyColor
                out.append(NSAttributedString(string: line.text + nl, attributes: textAttrs))
            }
        }
        tv.textStorage?.setAttributedString(out)
        // Explicitly measure and size the horizontally-resizable documentView so glyphs are never clipped to width 0.
        if let layout = tv.layoutManager, let container = tv.textContainer {
            layout.ensureLayout(for: container)
            let used = layout.usedRect(for: container)
            scroll.contentWidth = ceil(used.width) + tv.textContainerInset.width * 2 + 24
            scroll.contentHeight = ceil(used.height) + tv.textContainerInset.height * 2 + 8
            scroll.syncDocumentFrame()
        }
        tv.needsDisplay = true
    }
}
