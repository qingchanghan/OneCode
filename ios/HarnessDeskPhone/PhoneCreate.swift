import SwiftUI

/// Creating a native session from the phone: agent, machine, project, first message.
struct PhoneCreate: View {
    let relay: PhoneRelay
    let machines: [MachineRoute]
    let sessions: [PhoneSession]
    let complete: (PhoneSession, String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @AppStorage("phone.new.target") private var target = ""
    @AppStorage("phone.new.agent") private var agent = "Codex"
    @AppStorage("phone.new.project") private var project = ""
    @AppStorage("phone.new.message") private var message = ""
    @State private var error = ""
    @State private var busy = false
    @FocusState private var editing: Bool

    private var targetSummary: String {
        let m = machines.first { $0.id == destination }?.name ?? "开发机"
        let p = project.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = p.split(separator: "/")
        let shortP = p.isEmpty ? "未选择目录" : (parts.count > 2 ? parts.suffix(2).joined(separator: "/") : p)
        return "\(agent) · \(m) · \(shortP)"
    }

    private var destination: String {
        target.isEmpty ? (machines.first { $0.id == relay.target && $0.online }?.id ?? machines.first { $0.online }?.id ?? relay.target) : target
    }
    private var projects: [String] {
        var seen = Set<String>()
        let mine = sessions.filter { $0.target == destination && !$0.project.isEmpty }
        return (mine.filter { $0.agent == agent } + mine).compactMap { seen.insert($0.project).inserted ? $0.project : nil }.prefix(6).map { $0 }
    }
    private var needsPrompt: Bool { agent == "Claude Code" || agent == "Antigravity" }
    private struct Created: Decodable { let id, project: String; let notice: String? }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    field("Agent") {
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                            ForEach(["Codex", "DeepSeek Harness", "Claude Code", "Antigravity"], id: \.self) { name in
                                agentCard(name)
                            }
                        }
                    }
                    field("机器") {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(machines.filter(\.online)) { machine in
                                    PhoneChip(title: machine.name, selected: destination == machine.id) {
                                        target = machine.id; project = projects.first ?? ""
                                    }
                                }
                            }.padding(.horizontal, 1)
                        }
                    }
                    field("项目目录") {
                        VStack(alignment: .leading, spacing: 8) {
                            TextField("目标机上的绝对路径", text: $project)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .font(.system(.footnote, design: .monospaced))
                                .padding(.horizontal, 12).frame(height: 42)
                                .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 10))
                                .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.1)) }
                            ForEach(projects, id: \.self) { path in
                                Button { project = path } label: {
                                    HStack(spacing: 8) {
                                        Image(systemName: project == path ? "checkmark.circle.fill" : "clock.arrow.circlepath")
                                            .foregroundStyle(project == path ? Theme.accent(scheme) : .secondary)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(URL(fileURLWithPath: path).lastPathComponent).font(.footnote.weight(.medium))
                                            Text(path).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                                        }
                                        Spacer(minLength: 0)
                                    }.contentShape(Rectangle())
                                }.buttonStyle(.plain)
                            }
                        }
                    }
                    field(needsPrompt ? "首条消息" : "首条消息（可选）") {
                        VStack(alignment: .leading, spacing: 6) {
                            TextField(needsPrompt ? "\(agent) 会在创建时执行这条消息" : "创建后立即发送；留空则只创建会话",
                                      text: $message, axis: .vertical)
                                .lineLimit(3...8).focused($editing)
                                .padding(12).background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
                                .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.1)) }
                            if agent == "Codex", machines.first(where: { $0.id == destination })?.name.contains("Mac") == true {
                                Label("Mac 本机的 Codex 会话创建后只读，请在 Codex 中发送。", systemImage: "info.circle")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    HStack(spacing: 6) {
                        Image(systemName: "target").font(.caption).foregroundStyle(.secondary)
                        Text(verbatim: "执行目标：\(targetSummary)").font(.caption.monospaced()).foregroundStyle(.secondary)
                            .lineLimit(1).truncationMode(.middle)
                        Spacer(minLength: 4)
                        if !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Button("丢弃草稿", role: .destructive) { message = "" }.font(.caption)
                        }
                    }
                    if !error.isEmpty {
                        Label(error, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.orange)
                            .textSelection(.enabled)
                    }
                }.padding(18).padding(.bottom, 80)
            }
            .background(DeskInk.shelf(scheme))
            .scrollDismissesKeyboard(.interactively)
            .disabled(busy).interactiveDismissDisabled(busy)
            .onAppear { if project.isEmpty { project = projects.first ?? "" } }
            .onChange(of: destination) { _, _ in if project.isEmpty { project = projects.first ?? "" } }
            .navigationTitle("新会话").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .topBarTrailing) {
                    if busy { ProgressView() }
                }
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 6) {
                    if busy {
                        Text(needsPrompt ? "等待原生首轮完成，可能需要一会儿…" : "正在创建…")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Button { Task { await create() } } label: {
                        Text(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "创建会话" : "创建并发送")
                            .font(.body.weight(.semibold)).frame(maxWidth: .infinity).frame(height: 50)
                            .background(canCreate ? DeskInk.jade : Color.secondary.opacity(0.3), in: RoundedRectangle(cornerRadius: 14))
                            .foregroundStyle(.white)
                    }.buttonStyle(.plain).disabled(!canCreate)
                }.padding(.horizontal, 18).padding(.vertical, 10).background(.bar)
            }
        }
    }

    private var canCreate: Bool {
        !busy && !project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (!needsPrompt || !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }

    private func field<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            content()
        }
    }

    private func agentCard(_ name: String) -> some View {
        let on = agent == name
        return Button { agent = name; project = projects.first ?? project } label: {
            HStack(spacing: 9) {
                AgentMark(agent: name, size: 22)
                Text(name).font(.footnote.weight(.medium)).lineLimit(1).minimumScaleFactor(0.8)
                Spacer(minLength: 0)
            }.padding(.horizontal, 11).frame(height: 48)
                .background(on ? DeskInk.jade.opacity(0.12) : DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 12))
                .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(on ? DeskInk.jade.opacity(0.6) : Color.primary.opacity(0.08), lineWidth: on ? 1.5 : 1) }
        }.buttonStyle(.plain)
    }

    private func create() async {
        guard canCreate else { return }
        busy = true; defer { busy = false }
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            var cmd = Command(op: "create", agent: agent, text: needsPrompt ? text : "")
            cmd.project = project.trimmingCharacters(in: .whitespacesAndNewlines)
            let created = try await relay.routed(destination).call(cmd, as: Created.self)
            if !needsPrompt && !text.isEmpty {
                var send = Command(op: "send", agent: agent, id: created.id, text: text)
                send.project = nil
                _ = try? await relay.routed(destination).call(send, as: Receipt.self)
            }
            complete(PhoneSession(id: created.id, agent: agent, title: text.isEmpty ? "新会话" : text, project: created.project,
                                  updated: Date().timeIntervalSince1970 * 1000, archived: false, subagent: false,
                                  target: destination, machine: machines.first { $0.id == destination }?.name), created.notice)
        } catch { self.error = error.localizedDescription }
    }
}
