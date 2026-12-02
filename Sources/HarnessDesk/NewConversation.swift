import SwiftUI
import AppKit

/// Starting a conversation happens in the main column, like a fresh chat:
/// choose the agent, machine and project, then optionally write the first message.
struct NewConversationPage: View {
    @ObservedObject var store: Desk
    let sidebarVisible: Bool
    let toggleSidebar: () -> Void
    let close: () -> Void
    @Environment(\.colorScheme) private var scheme
    @AppStorage("new.host") private var host = "local"
    @AppStorage("new.agent") private var agent = "Codex"
    @AppStorage("reading.size") private var readingSize = 13.0
    @State private var project = ""
    @State private var message = ""
    @State private var browsing = false
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focused: Bool

    private var needsMessage: Bool { agent == "Claude Code" || agent == "Antigravity" }
    private var readOnlyLocalCodex: Bool { host == "local" && agent == "Codex" }
    private var recentProjects: [String] {
        var seen = Set<String>()
        let mine = store.sessions.filter { $0.host == host && !$0.project.isEmpty }
        let preferred = mine.filter { $0.agent == agent } + mine
        return preferred.compactMap { seen.insert($0.project).inserted ? $0.project : nil }.prefix(6).map { $0 }
    }
    private var canCreate: Bool {
        !busy && !project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (!needsMessage || !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    var body: some View {
        VStack(spacing: 0) {
            WorkspaceHeader(sidebarVisible: sidebarVisible, title: "新会话", toggleSidebar: toggleSidebar) {
                Button(action: close) { Image(systemName: "xmark") }.buttonStyle(ChromeIconStyle()).help("取消 (Esc)")
                    .keyboardShortcut(.cancelAction)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 26) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("开始新会话").font(.system(size: 26, weight: .semibold))
                        Text("会话由所选机器上的原生 Agent 创建，之后可在 OneCode、手机和原生客户端之间继续。")
                            .font(.system(size: 13)).foregroundStyle(.secondary)
                    }
                    section("Agent") {
                        HStack(spacing: 10) {
                            ForEach(Session.supportedAgents, id: \.self) { name in agentCard(name) }
                        }
                    }
                    section("机器") {
                        HStack(spacing: 8) {
                            ForEach(store.hosts, id: \.self) { name in
                                Chip(selected: host == name, action: { host = name }) {
                                    Circle().fill(store.online.contains(name) ? Color.green : Color.orange).frame(width: 6, height: 6)
                                    Text(name == "local" ? "本机" : name)
                                }
                            }
                        }
                    }
                    section("项目目录") {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                Image(systemName: "folder").foregroundStyle(.secondary)
                                TextField("绝对路径，或 ~/ 开头的路径", text: $project).textFieldStyle(.plain)
                                    .font(.system(size: 13, design: .monospaced))
                                Button("浏览…") { if host == "local" { chooseFolder() } else { browsing = true } }
                                    .controlSize(.small)
                            }.padding(.horizontal, 12).frame(height: 38)
                                .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 9))
                                .overlay { RoundedRectangle(cornerRadius: 9).strokeBorder(MacChrome.outline.opacity(0.7)) }
                            if !recentProjects.isEmpty {
                                FlowChips(items: recentProjects, selected: project) { project = $0 }
                            }
                        }
                    }
                    section(needsMessage ? "首条消息" : "首条消息（可选）") {
                        VStack(alignment: .leading, spacing: 8) {
                            ZStack(alignment: .topLeading) {
                                if message.isEmpty {
                                    Text(needsMessage ? "\(agent) 会在创建时执行这条消息" : "创建后立即发送给 \(agent)；留空则只创建会话")
                                        .foregroundStyle(.tertiary).padding(.top, 1).padding(.leading, 5)
                                }
                                TextEditor(text: $message).scrollContentBackground(.hidden).focused($focused)
                                    .frame(minHeight: 70, maxHeight: 160)
                            }.font(.system(size: readingSize)).padding(10)
                                .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
                                .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(focused ? Theme.ink.opacity(0.6) : MacChrome.outline.opacity(0.7)) }
                            if readOnlyLocalCodex {
                                Label("本机 Codex Desktop 的会话在 OneCode 中只读：创建后请在 Codex 里发送。", systemImage: "info.circle")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle.fill").font(.callout).foregroundStyle(.red)
                            .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                    HStack(spacing: 10) {
                        if busy {
                            ProgressView().controlSize(.small)
                            Text(needsMessage ? "等待原生首轮完成…" : "正在创建…").font(.callout).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("取消", action: close).controlSize(.large)
                        Button { Task { await create() } } label: {
                            Text(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "创建会话" : "创建并发送").frame(minWidth: 90)
                        }.buttonStyle(.borderedProminent).controlSize(.large)
                            .keyboardShortcut(.return, modifiers: .command).disabled(!canCreate)
                    }
                }.padding(.horizontal, 32).padding(.vertical, 36).frame(maxWidth: 680).frame(maxWidth: .infinity)
                    .disabled(busy)
            }
        }.background(DeskInk.paper(scheme))
            .onAppear {
                if !store.hosts.contains(host) { host = store.hosts.first ?? "local" }
                if let selected = store.selected, selected.host == host, !selected.project.isEmpty { project = selected.project }
                else { project = recentProjects.first ?? "" }
            }
            .onChange(of: host) { _, _ in project = recentProjects.first ?? ""; error = nil }
            .sheet(isPresented: $browsing) {
                RemoteFolderPicker(host: host, initial: project) { path in project = path; browsing = false }
            }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary)
            content()
        }
    }

    private func agentCard(_ name: String) -> some View {
        let on = agent == name
        let hint: String = {
            switch name {
            case "Codex": return host == "local" ? "本机只读" : "可发送与引导"
            case "DeepSeek Harness": return "可发送与引导"
            default: return "通过 CLI 发送"
            }
        }()
        return Button { agent = name } label: {
            VStack(alignment: .leading, spacing: 10) {
                AgentMark(agent: name, size: 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.system(size: 13, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.85)
                    Text(hint).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                }
            }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(on ? Theme.ink.opacity(scheme == .dark ? 0.16 : 0.07) : DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 11))
                .overlay { RoundedRectangle(cornerRadius: 11).strokeBorder(on ? Theme.ink : MacChrome.outline.opacity(0.7), lineWidth: on ? 1.5 : 1) }
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
        if panel.runModal() == .OK, let url = panel.url { project = url.path }
    }

    private func create() async {
        guard canCreate else { return }
        busy = true; defer { busy = false }; error = nil
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let path = project.trimmingCharacters(in: .whitespacesAndNewlines)
            let created: Created = try await Worker.call(["--host", host, "create", agent, path], input: needsMessage ? text : "")
            if !needsMessage && !text.isEmpty && !readOnlyLocalCodex {
                let input = String(decoding: try JSONEncoder().encode(TurnInput(text: text, images: [], options: nil)), as: UTF8.self)
                let _: Receipt = try await Worker.call(["--host", host, "send", agent, created.id, "--structured"], input: input)
            }
            await store.openCreated(host: host, agent: agent, id: created.id, project: created.project,
                                    title: text.isEmpty ? "新会话" : String(text.prefix(80)))
            store.creationNotice = created.notice
            message = ""
            close()
        } catch { self.error = error.localizedDescription }
    }

    private struct Created: Decodable { let id, project: String; let notice: String? }
}

private struct Chip<Label: View>: View {
    let selected: Bool
    let action: () -> Void
    @ViewBuilder let label: () -> Label
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) { label() }.font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                .padding(.horizontal, 12).frame(height: 30)
                .background(selected ? Theme.ink.opacity(scheme == .dark ? 0.2 : 0.1) : DeskInk.raised(scheme), in: Capsule(style: .circular))
                .overlay { Capsule(style: .circular).strokeBorder(selected ? Theme.ink.opacity(0.8) : Theme.border(scheme), lineWidth: selected ? 1.2 : 1) }
                .contentShape(Capsule(style: .circular))
        }.buttonStyle(.plain).focusEffectDisabled()   // the square focus ring cut through the capsule
    }
}

/// Recent project paths as wrapping chips.
private struct FlowChips: View {
    let items: [String]
    let selected: String
    let pick: (String) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("最近使用").font(.system(size: 11)).foregroundStyle(.tertiary)
            ForEach(items, id: \.self) { path in
                Button { pick(path) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: path == selected ? "checkmark.circle.fill" : "clock.arrow.circlepath")
                            .foregroundStyle(path == selected ? Theme.ink : .secondary).frame(width: 14)
                        Text(URL(fileURLWithPath: path).lastPathComponent).font(.system(size: 12.5, weight: .medium))
                        Text(verbatim: path).font(.system(size: 11, design: .monospaced)).foregroundStyle(.tertiary)
                            .lineLimit(1).truncationMode(.head)
                        Spacer(minLength: 0)
                    }.padding(.horizontal, 8).frame(height: 26).contentShape(Rectangle())
                }.buttonStyle(SidebarRowStyle())
            }
        }
    }
}

struct RemoteFolderPicker: View {
    struct Directory: Decodable { let path, parent: String; let folders: [String] }
    let host, initial: String
    let select: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var page: Directory?
    @State private var target = ""
    @State private var error: String?
    @State private var loading = false
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(host, systemImage: "server.rack").font(.headline)
            HStack {
                Button { target = page?.parent ?? "" } label: { Image(systemName: "arrow.up") }.accessibilityLabel("上一级目录")
                    .disabled(loading || page == nil || page?.parent == page?.path).accessibilityLabel("上级目录")
                Text(verbatim: page?.path ?? target).font(.callout.monospaced()).lineLimit(1).truncationMode(.head)
                Spacer()
                Button("主目录") { target = "~" }
            }
            if let error { Text(error).foregroundStyle(.red).font(.caption) }
            List(page?.folders ?? [], id: \.self) { folder in
                Button {
                    if let page { target = URL(fileURLWithPath: page.path).appendingPathComponent(folder).path }
                } label: { Label(folder, systemImage: "folder").frame(maxWidth: .infinity, alignment: .leading) }.buttonStyle(.plain)
            }.disabled(loading)
            HStack {
                if loading { ProgressView().controlSize(.small) }
                Spacer()
                Button("取消") { dismiss() }
                Button("选择此目录") { if let page { select(page.path) } }.disabled(loading || page == nil || error != nil)
                    .buttonStyle(.borderedProminent)
            }
        }.padding(18).frame(width: 460, height: 400)
        .onAppear { target = initial.isEmpty ? "~" : initial }
        .task(id: target) {
            guard !target.isEmpty else { return }
            loading = true; error = nil
            do {
                let next: Directory = try await Worker.call(["--host",host,"folders",target])
                guard !Task.isCancelled else { return }
                page = next
            } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
            if !Task.isCancelled { loading = false }
        }
    }
}
