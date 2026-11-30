import SwiftUI
import AppKit

struct NewConversation: View {
    @ObservedObject var store: Desk
    @Environment(\.dismiss) private var dismiss
    @State private var host: String
    @State private var agent: String
    @State private var project: String
    @State private var message = ""
    @State private var browsing = false
    @State private var busy = false
    @State private var error: String?

    init(store: Desk) {
        self.store = store
        _host = State(initialValue: store.selected?.host ?? store.hosts.first ?? "local")
        _agent = State(initialValue: store.selected?.agent ?? "Codex")
        _project = State(initialValue: store.selected?.project ?? "")
    }
    private var needsMessage: Bool { agent == "Claude Code" || agent == "Antigravity" }
    private var projects: [String] {
        var seen = Set<String>()
        return store.sessions.compactMap { session in
            guard session.host == host, !session.project.isEmpty, seen.insert(session.project).inserted else { return nil }
            return session.project
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Label("新建会话", systemImage: "square.and.pencil").font(.title2.weight(.semibold))
            VStack(alignment: .leading, spacing: 12) {
                Picker("机器", selection: $host) {
                    ForEach(store.hosts, id: \.self) { Text($0 == "local" ? "本机" : $0).tag($0) }
                }.onChange(of: host) { _ in project = projects.first ?? ""; error = nil }
                Picker("Agent", selection: $agent) {
                    ForEach(["Codex","DeepSeek Harness","Claude Code","Antigravity"], id: \.self) { Text($0).tag($0) }
                }
                Text("项目目录").font(.callout.weight(.medium))
                HStack {
                    TextField("绝对路径或 ~/ 路径", text: $project)
                    Menu {
                        Button("浏览目录…") { if host == "local" { chooseFolder() } else { browsing = true } }; Divider()
                        ForEach(projects, id: \.self) { path in Button(path) { project = path } }
                    } label: { Image(systemName: "folder") }.fixedSize().accessibilityLabel("选择项目目录")
                }
                if needsMessage {
                    TextField("首条消息", text: $message, axis: .vertical).lineLimit(2...5).textFieldStyle(.roundedBorder)
                    Text("创建后由所选机器上的原生 CLI 执行首轮。").font(.caption).foregroundStyle(.secondary)
                } else if host == "local" && agent == "Codex" {
                    Text("本机 Codex 会话可在这里阅读，发送和引导请在 Codex 中进行。").font(.caption).foregroundStyle(.secondary)
                }
            }.disabled(busy)
            if let error { Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled) }
            HStack {
                if busy { ProgressView().controlSize(.small); Text(needsMessage ? "等待原生首轮完成…" : "正在创建…").font(.caption) }
                Spacer()
                Button("取消") { dismiss() }.disabled(busy).keyboardShortcut(.cancelAction)
                Button(needsMessage ? "创建并发送" : "创建会话") { Task { await create() } }
                    .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    .disabled(busy || project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                              needsMessage && message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }.padding(24).frame(width: 460).interactiveDismissDisabled(busy)
            .sheet(isPresented: $browsing) {
                RemoteFolderPicker(host: host, initial: project) { path in project = path; browsing = false }
            }
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
        if panel.runModal() == .OK, let url = panel.url { project = url.path }
    }

    private func create() async {
        guard !busy else { return }
        busy = true; defer { busy = false }; error = nil
        do {
            let path = project.trimmingCharacters(in: .whitespacesAndNewlines)
            let created: Created = try await Worker.call(["--host",host,"create",agent,path], input: needsMessage ? message : "")
            await store.openCreated(host: host, agent: agent, id: created.id, project: created.project, title: needsMessage ? message : "新会话")
            store.creationNotice = created.notice
            dismiss()
        } catch { self.error = error.localizedDescription }
    }

    private struct Created: Decodable { let id, project: String; let notice: String? }
}

private struct RemoteFolderPicker: View {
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
                Button { target = page?.parent ?? "" } label: { Image(systemName: "arrow.up") }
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
            }
        }.padding(18).frame(width: 440,height: 380)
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
