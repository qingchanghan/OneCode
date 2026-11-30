import SwiftUI

struct ThreadView: View {
    let session: PhoneSession
    let relay: PhoneRelay
    let host: String
    @Binding var draft: String

    @Environment(\.scenePhase) private var phase
    @Environment(\.colorScheme) private var scheme
    @State private var page: History?
    @State private var before: Int?
    @State private var owner: Owner?
    @State private var historyError: String?
    @State private var statusError: String?
    @State private var delivery: String?
    @State private var submitting = false
    @State private var revision = 0
    @State private var following = true
    @FocusState private var editing: Bool

    private struct PollKey: Equatable {
        let active: Bool
        let before: Int?
        let revision: Int
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if let page {
                        if page.start > 0 {
                            Button("更早的消息") { selectPage(page.start) }
                        }
                        TranscriptView(events: page.items, start: page.start, agent: session.agent)
                        if page.items.isEmpty {
                            ContentUnavailableView("暂无消息", systemImage: "bubble.left")
                        }
                        if let usage = page.usage, !usage.description.isEmpty {
                            Text(usage.description).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                        }
                    } else if historyError == nil { ProgressView("正在读取会话") }
                    if let historyError { Text(historyError).font(.footnote).foregroundStyle(.secondary) }
                    Color.clear.frame(height: 1).id("end")
                }.padding()
            }
            .defaultScrollAnchor(before == nil ? .bottom : .top, for: .initialOffset)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentSize.height - geometry.visibleRect.maxY < 120
            } action: { _, nearEnd in following = nearEnd }
            .onChange(of: page?.items) { old, _ in
                if before == nil && (following || old == nil) { proxy.scrollTo("end", anchor: .bottom) }
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(DeskInk.paper(scheme))
        .toolbar(.visible, for: .navigationBar)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 2) {
                    Text(verbatim: session.shortTitle).font(.subheadline.weight(.semibold)).lineLimit(1)
                    Text([host, session.agent].joined(separator: "  /  ")).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            if before != nil { ToolbarItem(placement: .topBarTrailing) { Button("最新") { selectPage(nil) } } }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .onChange(of: phase) { _, next in
            if next != .active { owner = nil }
        }
        .task(id: PollKey(active: phase == .active, before: before, revision: revision)) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                async let state: Void = refreshOwner()
                await refreshPage()
                await state
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
            }
        }
    }

    private func selectPage(_ cursor: Int?) {
        page = nil
        before = cursor
        historyError = nil
    }

    private func refreshPage() async {
        let cursor = before
        var command = Command(op: "history", agent: session.agent, id: session.id)
        command.before = cursor
        do {
            let result = try await relay.call(command, as: History.self)
            guard !Task.isCancelled, before == cursor else { return }
            page = result
            historyError = nil
        } catch { if !Task.isCancelled { historyError = error.localizedDescription } }
    }

    private func refreshOwner() async {
        do {
            let result = try await relay.call(Command(op: "status", agent: session.agent, id: session.id), as: Owner.self)
            guard !Task.isCancelled else { return }
            owner = result
            statusError = nil
        } catch {
            if !Task.isCancelled { owner = nil; statusError = error.localizedDescription }
        }
    }

    private var canSubmit: Bool {
        phase == .active && owner?.connected == true && !submitting && before == nil
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.utf8.count <= 60000
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            Divider()
            if let delivery { Text(delivery).font(.footnote).padding(.horizontal) }
            let status = statusError ?? owner?.detail ?? (owner?.connected == true ? (owner?.running == true ? "正在回复" : "就绪") : "正在连接")
            HStack {
                Text(draft.utf8.count > 60000 ? "消息超过 60 KB" : status)
                    .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                Spacer()
                if before != nil { Button("回到最新消息") { selectPage(nil) }.font(.caption) }
            }.padding(.horizontal)
            HStack(alignment: .bottom, spacing: 10) {
                TextField("写消息…", text: $draft, axis: .vertical).lineLimit(1...5)
                    .focused($editing).padding(10)

                if owner?.running == true {
                    Button("引导", systemImage: "arrow.turn.up.right") { submit("steer") }
                        .disabled(!canSubmit || (session.agent == "Codex" && owner?.turn == nil))
                        .accessibilityLabel("引导当前轮")
                    if session.agent == "DeepSeek Harness" {
                        Menu {
                            Button("排到下一轮") { submit("send") }
                        } label: { Label("更多发送方式", systemImage: "ellipsis.circle") }
                        .labelStyle(.iconOnly).disabled(!canSubmit)
                    }
                } else {
                    Button { submit("send") } label: {
                        Image(systemName: "arrow.up.circle.fill").font(.title)
                    }.disabled(!canSubmit).accessibilityLabel("发送消息")
                }
            }.padding(.horizontal, 12).padding(.bottom, 10)
        }.padding(.top, 9)
            .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 19))
            .overlay(RoundedRectangle(cornerRadius: 19).stroke(DeskInk.edge))
            .padding(.horizontal, 10).padding(.vertical, 5)
    }

    private func submit(_ op: String) {
        guard canSubmit else { return }
        let text = draft
        let command = Command(op: op, agent: session.agent, id: session.id, text: text,
                              expectedTurnId: op == "steer" ? owner?.turn : nil)
        submitting = true
        delivery = nil
        editing = false
        Task {
            defer { submitting = false; revision += 1 }
            do {
                let receipt = try await relay.call(command, as: Receipt.self)
                guard receipt.accepted else { throw RelayError("原生服务未确认") }
                if draft == text { draft = "" }
                delivery = op == "steer" ? "已送达当前轮" : "原生服务已接收消息"
            } catch {
                delivery = error.localizedDescription + "。请先核对聊天记录，再决定是否重发。"
            }
        }
    }
}
