import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import ImageIO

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
    @State private var picked: PhotosPickerItem?
    @State private var photo: PhoneImage?
    @State private var info: NativeInfo?
    @State private var details=false
    @State private var showingChanges = false
    @State private var settings=false
    @State private var modelID=""
    @State private var effort=""
    @State private var tier=""
    @State private var loadingImage=false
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
        .environment(\.sessionImage) { ref in
            var cmd=Command(op: ref.nativeId == nil ? "image":"attachment",agent:session.agent,id:session.id)
            cmd.index=ref.index; cmd.part=ref.part; cmd.attachmentId=ref.nativeId
            return try await relay.call(cmd,as:ImageBytes.self)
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
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("会话详情", systemImage: "info.circle") { details = true }
                    if page?.items.contains(where: { $0.activityType == "diff" }) == true {
                        Button("本页变更", systemImage: "doc.badge.plus") { showingChanges = true }
                    }
                } label: { Image(systemName: "ellipsis").accessibilityLabel("会话操作") }
            }
            if before != nil { ToolbarItem(placement: .topBarTrailing) { Button("最新") { selectPage(nil) } } }
        }
        .sheet(isPresented: $showingChanges) {
            NavigationStack {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(Array((page?.items ?? []).enumerated()), id: \.offset) { _, event in
                            if event.activityType == "diff" { CodePanel(fenced: "diff\n" + event.text) }
                        }
                    }.padding()
                }.navigationTitle("本页变更").navigationBarTitleDisplayMode(.inline)
                 .toolbar { Button("完成") { showingChanges = false } }
            }
        }
        .sheet(isPresented:$details) {
            NavigationStack {
                ScrollView {
                    SessionDetails(machine:host,project:session.project,agent:session.agent,status:owner?.detail ?? "读取中",
                                   usage:page?.usage,info:info,goal:page?.goal,quota:page?.quota,issue:statusError ?? "")
                }.toolbar { Button("完成"){details=false} }
                .task { do { info=try await relay.call(Command(op:"info",agent:session.agent,id:session.id),as:NativeInfo.self) }
                        catch { statusError=error.localizedDescription } }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .task(id: session.identity) { info = try? await relay.call(Command(op: "info", agent: session.agent, id: session.id), as: NativeInfo.self) }
        .onChange(of: phase) { _, next in
            if next != .active { owner = nil }
        }
        .task(id: PollKey(active: phase == .active, before: before, revision: revision)) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                async let state: Void = refreshOwner()
                await refreshPage()
                await state
                do { try await Task.sleep(for: .milliseconds(before == nil && page?.revision != nil && historyError == nil ? 100 : 3000)) } catch { return }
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
        if cursor == nil {command.after=page?.revision}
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
            && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || photo != nil) && !loadingImage && draft.utf8.count <= 60000
    }

    private var selectedModel: ModelChoice? {
        info?.models.first { $0.id == modelID }
    }

    private var currentModel: ModelChoice? {
        selectedModel ?? info?.models.first { $0.model == info?.model && (info?.provider == nil || $0.provider == info?.provider) }
            ?? info?.models.first { $0.isDefault == true }
    }

    private var modelLabel: String {
        [currentModel?.label ?? info?.model ?? "模型", (selectedModel == nil ? info?.effort : effort).flatMap { Self.optionLabel($0) }]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private static func optionLabel(_ raw: String) -> String? {
        guard !raw.isEmpty else { return nil }
        return ["minimal":"最小","low":"低","medium":"中","high":"高","xhigh":"极高","max":"最大",
                "priority":"快速","fast":"快速","ultrafast":"超快","__standard":"标准"][raw] ?? raw
    }

    private var composer: some View {
        VStack(spacing: 0) {
            if let delivery { Text(delivery).font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 14) }
            if before != nil { Button("回到最新消息") { selectPage(nil) }.font(.subheadline).padding(6) }
            if owner?.connected == true {
                VStack(alignment: .leading, spacing: 3) {
                    if photo != nil { Button("移除已选图片", systemImage: "xmark.circle") { picked = nil; photo = nil } }
                    TextField(owner?.running == true ? "引导当前轮…" : "发消息给 " + session.agent, text: $draft, axis: .vertical)
                        .lineLimit(1...5).focused($editing).padding(.horizontal, 4).padding(.top, 5)
                    HStack(spacing: 4) {
                        PhotosPicker(selection: $picked, matching: .images) {
                            Image(systemName: "paperclip").frame(width: 40, height: 44)
                        }.accessibilityLabel("添加图片").disabled(submitting)
                        Button { settings = true } label: {
                            HStack(spacing: 5) {
                                Text(verbatim: modelLabel).lineLimit(1)
                                Image(systemName: "chevron.down").font(.caption2)
                            }.font(.subheadline).frame(minHeight: 44)
                        }.accessibilityLabel("下一轮模型设置，" + modelLabel).disabled(submitting || owner?.running == true)
                        Spacer(minLength: 0)
                        if owner?.running == true && session.agent == "DeepSeek Harness" {
                            Menu {
                                Button("排到下一轮") { submit("send") }
                            } label: { Image(systemName: "ellipsis").frame(width: 36, height: 44) }
                                .accessibilityLabel("更多发送方式").disabled(!canSubmit)
                        }
                        let steer = owner?.running == true
                        let enabled = canSubmit && !(steer && session.agent == "Codex" && owner?.turn == nil)
                        Button { submit(steer ? "steer" : "send") } label: {
                            Image(systemName: steer ? "arrow.turn.up.right" : "arrow.up")
                                .font(.body.weight(.semibold)).foregroundStyle(DeskInk.paper(scheme))
                                .frame(width: 34, height: 34).background(Color.primary.opacity(enabled ? 1 : 0.35), in: Circle())
                                .frame(width: 44, height: 44)
                        }.buttonStyle(.plain).disabled(!enabled).accessibilityLabel(steer ? "引导当前轮" : "发送消息")
                    }.foregroundStyle(.secondary)
                }.padding(.horizontal, 10).padding(.top, 6).padding(.bottom, 2)
                 .background(DeskInk.raised(scheme), in: RoundedRectangle(cornerRadius: 14))
                 .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color.primary.opacity(0.17)) }
                 .shadow(color: .black.opacity(0.06), radius: 5, y: 2)
                if draft.utf8.count > 60000 { Text("消息超过 60 KB").font(.caption).foregroundStyle(.red) }
                else if owner?.running == true { Text("当前轮正在执行").font(.caption).foregroundStyle(.secondary) }
            } else {
                Label(statusError ?? owner?.detail ?? "正在连接", systemImage: "bubble.left")
                    .font(.footnote).foregroundStyle(.secondary).padding(7)
            }
            if let metrics = page?.metrics {
                ConversationStatusBar(metrics: metrics, loading: false)
            } else if let usage = page?.usage, !usage.description.isEmpty {
                Button { details = true } label: {
                    Label(usage.description, systemImage: "chart.bar").font(.caption).lineLimit(1).padding(8)
                }.foregroundStyle(.secondary)
            }
        }.task(id:picked) {
            guard let picked else { return }
            loadingImage=true
            defer { if self.picked==picked { loadingImage=false } }
            do {
                guard let data=try await picked.loadTransferable(type:Data.self),
                      let source=CGImageSourceCreateWithData(data as CFData,nil),let uti=CGImageSourceGetType(source) else {
                    throw RelayError("无法读取选中的照片")
                }
                let mime=UTType(uti as String)?.preferredMIMEType ?? ""
                let image:PhoneImage
                if data.count<=5*1024*1024 && ["image/png","image/jpeg","image/gif","image/webp"].contains(mime) {
                    image=PhoneImage(name:"图片",mediaType:mime,data:data.base64EncodedString())
                } else {
                    let options=[kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceCreateThumbnailWithTransform:true,kCGImageSourceThumbnailMaxPixelSize:2048] as CFDictionary
                    let output=NSMutableData()
                    guard let thumb=CGImageSourceCreateThumbnailAtIndex(source,0,options),
                          let dest=CGImageDestinationCreateWithData(output,UTType.jpeg.identifier as CFString,1,nil)
                    else { throw RelayError("无法转换照片") }
                    CGImageDestinationAddImage(dest,thumb,[kCGImageDestinationLossyCompressionQuality:0.85] as CFDictionary)
                    guard CGImageDestinationFinalize(dest),output.length<=5*1024*1024 else { throw RelayError("照片编码后仍超过 5 MiB") }
                    image=PhoneImage(name:"照片.jpg",mediaType:"image/jpeg",data:(output as Data).base64EncodedString())
                }
                if !Task.isCancelled { photo=image }
            } catch { if !Task.isCancelled { delivery=error.localizedDescription; photo=nil } }
        }
        .sheet(isPresented:$settings) {
            NavigationStack { Form {
                if let info {
                    Picker("模型",selection:Binding(get: { modelID }, set: { modelID = $0; effort = ""; tier = "" })) { Text("沿用原生设置").tag(""); ForEach(info.models){ model in Text(model.provider.map { $0+" / "+model.label } ?? model.label).tag(model.id) } }
                    if let m = currentModel {
                        if !m.efforts.isEmpty { Picker("思考强度",selection:Binding(get: { effort }, set: { if modelID.isEmpty { modelID = m.id }; effort = $0 })) { Text("原生默认").tag(""); ForEach(m.efforts,id:\.self){Text(Self.optionLabel($0) ?? $0).tag($0)} } }
                        if !m.tiers.isEmpty { Picker("速度",selection:Binding(get: { tier }, set: { if modelID.isEmpty { modelID = m.id }; tier = $0 })) { Text("沿用").tag("");Text("标准").tag("__standard"); ForEach(m.tiers,id:\.self){Text(Self.optionLabel($0) ?? $0).tag($0)} } }
                    }
                } else { ProgressView() }
            }.navigationTitle("下一轮设置").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成"){settings=false} }
            .task { do { info=try await relay.call(Command(op:"info",agent:session.agent,id:session.id),as:NativeInfo.self) }
                    catch { delivery=error.localizedDescription;settings=false } }
            }.presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
        }.padding(.horizontal, 12).padding(.top, 5).background(DeskInk.paper(scheme))
    }

    private func submit(_ op: String) {
        guard canSubmit else { return }
        let text = draft
        var command = Command(op: op, agent: session.agent, id: session.id, text: text,
                              expectedTurnId: op == "steer" ? owner?.turn : nil)
        if let photo { command.images=[photo] }
        if op=="send",owner?.running != true,let m=info?.models.first(where:{$0.id==modelID}) {
            var o=["model":m.model];o["provider"]=m.provider
            if !effort.isEmpty { o["effort"]=effort };if !tier.isEmpty { o["serviceTier"]=tier }
            command.options=o
        }
        submitting = true
        delivery = nil
        editing = false
        Task {
            defer { submitting = false; revision += 1 }
            do {
                let receipt = try await relay.call(command, as: Receipt.self)
                guard receipt.accepted else { throw RelayError("原生服务未确认") }
                if draft == text { draft = "" }; photo=nil;picked=nil
                if command.options != nil { modelID="";effort="";tier="" }
                delivery = op == "steer" ? "已送达当前轮" : "原生服务已接收消息"
            } catch {
                delivery = error.localizedDescription + "。请先核对聊天记录，再决定是否重发。"
            }
        }
    }
}
