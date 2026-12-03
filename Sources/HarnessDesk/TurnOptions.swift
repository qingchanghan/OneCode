import SwiftUI
import AppKit
import UniformTypeIdentifiers
import ImageIO

struct DraftImage: Identifiable, Encodable, Equatable {
    var id = UUID()
    let name, mediaType, data: String
    enum CodingKeys: String, CodingKey { case name, mediaType, data }
    static func read(_ url: URL) throws -> DraftImage {
        let maxBytes = 6 * 1024 * 1024
        let bytes = try Data(contentsOf: url)
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              let uti = CGImageSourceGetType(source) else {
            throw ClientError.message("无法读取图片：\(url.lastPathComponent)")
        }
        let mime = UTType(uti as String)?.preferredMIMEType ?? ""
        if bytes.count <= maxBytes && ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(mime) {
            return DraftImage(name: url.lastPathComponent, mediaType: mime, data: bytes.base64EncodedString())
        }
        // Automatically downscale oversized images or transcode HEIC / TIFF / BMP to PNG/JPEG.
        if let encoded = encodeSource(source, name: url.lastPathComponent) { return encoded }
        throw ClientError.message("图片过大或格式不支持（支持 PNG、JPEG、WebP、GIF、HEIC、TIFF）")
    }

    static func fromData(_ bytes: Data, name: String) -> DraftImage? {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return nil }
        let uti = CGImageSourceGetType(source).map { $0 as String } ?? ""
        let mime = UTType(uti)?.preferredMIMEType ?? ""
        if bytes.count <= 4_500_000 && ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(mime) {
            return DraftImage(name: name, mediaType: mime, data: bytes.base64EncodedString())
        }
        return encodeSource(source, name: name)
    }

    private static func encodeSource(_ source: CGImageSource, name: String) -> DraftImage? {
        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let w = (props?[kCGImagePropertyPixelWidth] as? Int) ?? 0
        let h = (props?[kCGImagePropertyPixelHeight] as? Int) ?? 0
        let cg: CGImage?
        if max(w, h) > 2400 {
            cg = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 2400
            ] as CFDictionary)
        } else {
            cg = CGImageSourceCreateImageAtIndex(source, 0, nil)
        }
        guard let cg else { return nil }
        let rep = NSBitmapImageRep(cgImage: cg)
        if let png = rep.representation(using: .png, properties: [:]), png.count <= 4_500_000 {
            let finalName = name.lowercased().hasSuffix(".png") ? name : ((name as NSString).deletingPathExtension + ".png")
            return DraftImage(name: finalName, mediaType: "image/png", data: png.base64EncodedString())
        }
        if let jpg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.88]), jpg.count <= 6 * 1024 * 1024 {
            let finalName = ((name as NSString).deletingPathExtension.isEmpty ? "粘贴的图片" : (name as NSString).deletingPathExtension) + ".jpg"
            return DraftImage(name: finalName, mediaType: "image/jpeg", data: jpg.base64EncodedString())
        }
        return nil
    }
}

extension DraftImage {
    /// Encodes pasted or dropped pixels as PNG (or JPEG if huge), downscaling very large retina images.
    static func png(_ image: NSImage, name: String) -> DraftImage? {
        if let tiff = image.tiffRepresentation, let encoded = fromData(tiff, name: name) { return encoded }
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        let rep = NSBitmapImageRep(cgImage: cg)
        if let png = rep.representation(using: .png, properties: [:]), let encoded = fromData(png, name: name) { return encoded }
        return nil
    }
}

struct TurnOptions: Encodable, Equatable {
    var provider, model, effort, serviceTier: String?
}
struct TurnInput: Encodable { let text: String; let images: [DraftImage]; let options: TurnOptions? }

private struct PriceTier: Codable {
    let abovePromptTokens: Int
    let input, output, cacheRead, cacheWrite: Double
    let cacheWrite5m, cacheWrite1h: Double?
}
private struct MarketPrice: Decodable { let name, source: String; let price: ModelPrice }
private struct ModelPrice: Codable {
    let currency: String
    let input, output, cacheRead, cacheWrite: Double
    var cacheWrite5m, cacheWrite1h: Double?
    var tiers: [PriceTier]? = nil
}
private struct PriceReply: Decodable { let price: ModelPrice? }
private struct PriceEditor: View {
    let host, provider, model: String
    @State private var fields=["","","","","",""]
    @State private var currency="CNY"
    @State private var serviceID=""
    @State private var importedTiers:[PriceTier]?
    @State private var feedback=""
    @State private var busy=true
    private let labels=["输入","输出","缓存读取","缓存写入","5 分钟写入","60 分钟写入"]
    var body: some View {
        VStack(alignment:.leading, spacing: 8) {
            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 6) {
                GridRow {
                    Text("币种").foregroundStyle(.secondary).gridColumnAlignment(.trailing)
                    TextField("USD", text:$currency).frame(width: 110)
                }
                ForEach(labels.indices,id:\.self) { i in
                    GridRow {
                        Text(labels[i]).foregroundStyle(.secondary)
                        TextField("每百万 token", text:$fields[i]).frame(width: 110).monospacedDigit()
                    }
                }
                GridRow {
                    Text("RTH 服务 ID").foregroundStyle(.secondary)
                    TextField("server_id", text:$serviceID).frame(width: 110)
                }
            }.textFieldStyle(.roundedBorder).controlSize(.small)
            HStack {
                Button("用 maas 读取") { Task { await fetchMarket() } }.disabled(busy || serviceID.isEmpty)
                Spacer()
                Button("保存单价") { Task { await save() } }.disabled(busy).keyboardShortcut(.defaultAction)
            }.controlSize(.small)
            if !feedback.isEmpty { Text(feedback).font(.caption).foregroundStyle(.secondary).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
        }.font(.system(size: 11)).padding(.top, 6).task {
            do {
                let result: PriceReply = try await Worker.call(["--host",host,"priceRead",provider,model])
                if let p=result.price { currency=p.currency; fields=[p.input,p.output,p.cacheRead,p.cacheWrite,p.cacheWrite5m,p.cacheWrite1h].map { $0.map { String($0) } ?? "" } }
            } catch { feedback=error.localizedDescription }
            busy=false
        }
    }
    private func fetchMarket() async {
        busy=true; defer {busy=false}
        do {
            let result:MarketPrice=try await Worker.call(["priceLookup",serviceID])
            let p=result.price
            currency=p.currency; importedTiers=p.tiers
            fields=[p.input,p.output,p.cacheRead,p.cacheWrite].map {String($0)} + ["",""]
            feedback=[result.name,result.source].filter{!$0.isEmpty}.joined(separator:" · ")
              + "。已读取常规价格和 " + String(p.tiers?.count ?? 0) + " 个额外阶梯。请核对供应商，在 RTH 网页补全适用的缓存时长价，再保存。"
        } catch {feedback=error.localizedDescription}
    }
    private func save() async {
        let n=fields.prefix(4).compactMap(Double.init)
        let extra=fields.suffix(2).filter { !$0.isEmpty }
        let unit=currency.uppercased()
        guard extra.allSatisfy({ Double($0).map { $0.isFinite && $0>=0 } ?? false }), n.count==4, n.allSatisfy({$0.isFinite && $0>=0}), unit.range(of:"^[A-Z]{3}$",options:.regularExpression) != nil
        else { feedback="请填写三位币种和四项非负单价"; return }
        busy=true; defer { busy=false }
        do {
            let p=ModelPrice(currency:unit,input:n[0],output:n[1],cacheRead:n[2],cacheWrite:n[3],cacheWrite5m:Double(fields[4]),cacheWrite1h:Double(fields[5]),tiers:importedTiers)
            var values=try JSONSerialization.jsonObject(with:JSONEncoder().encode(p)) as? [String:Any] ?? [:]
            if p.cacheWrite5m==nil { values["cacheWrite5m"]=NSNull() }
            if p.cacheWrite1h==nil { values["cacheWrite1h"]=NSNull() }
            let body=try JSONSerialization.data(withJSONObject:values)
            let _: PriceReply = try await Worker.call(["--host",host,"priceSave",provider,model],input:String(decoding:body,as:UTF8.self))
            feedback="已保存到 "+host
        } catch { feedback=error.localizedDescription }
    }
}

extension TurnOptions {
    func selected(in info: NativeInfo) -> ModelChoice? {
        let id = model ?? info.model
        let source = provider ?? (model == nil ? info.provider : nil)
        return info.models.first { $0.model == id && (source == nil || $0.provider == source) }
            ?? (id == nil ? info.models.first { $0.isDefault == true } : nil)
    }
    func effectiveEffort(_ info: NativeInfo, _ choice: ModelChoice?) -> String? {
        effort ?? ((model == nil || model == info.model && (provider == nil || provider == info.provider)) ? info.effort : nil) ?? choice?.defaultEffort
    }
    static func name(_ effort: String) -> String {
        ["off":"关闭","none":"关闭","minimal":"最小","low":"低","medium":"中","high":"高","xhigh":"极高","max":"最高","ultra":"超高"][effort] ?? effort
    }
}

struct TurnSettings: View {
    let info: NativeInfo
    let host: String
    @Binding var options: TurnOptions
    @State private var query = ""
    @State private var pricing = false
    @Environment(\.colorScheme) private var scheme
    private var choice: ModelChoice? { options.selected(in:info) }
    private var effort: String? { options.effectiveEffort(info,choice) }
    private var modified: Bool { options != TurnOptions() }

    static func tierName(_ id: String) -> String {
        ["__standard":"标准","default":"标准","priority":"快速","fast":"快速","flex":"弹性","ultrafast":"超快"][id] ?? id
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("下一轮设置").font(.system(size: 13, weight: .semibold))
                    Text(modified ? "已调整，仅对下一条消息生效" : "沿用会话当前的原生设置")
                        .font(.system(size: 11)).foregroundStyle(modified ? Theme.ink : .secondary)
                }
                Spacer()
                Button("恢复原生") { options = TurnOptions() }
                    .buttonStyle(.borderless).font(.system(size: 11)).disabled(!modified)
            }.padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 10)
            Divider()
            section("模型") {
                if info.models.count > 7 {
                    HStack(spacing: 5) {
                        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                        TextField("搜索模型", text: $query).textFieldStyle(.plain)
                        if !query.isEmpty {
                            Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }.accessibilityLabel("清除搜索").buttonStyle(.plain).foregroundStyle(.secondary)
                        }
                    }.font(.system(size: 12)).padding(.horizontal, 8).frame(height: 26)
                        .background(Color.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 6))
                        .padding(.bottom, 4)
                }
                ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(groups, id: \.0) { provider, models in
                            if groups.count > 1 {
                                Text(provider.isEmpty ? "其他" : provider).font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(.secondary).textCase(.uppercase)
                                    .padding(.horizontal, 8).padding(.top, 6).padding(.bottom, 2)
                            }
                            ForEach(models) { m in modelRow(m) }
                        }
                        if groups.isEmpty {
                            Text("没有匹配的模型").font(.system(size: 12)).foregroundStyle(.secondary).padding(8)
                        }
                    }
                }.frame(height: min(CGFloat(rowCount) * 38 + CGFloat(groups.count > 1 ? groups.count * 22 : 0), 250))
                .onAppear { if let id = choice?.id { reader.scrollTo(id, anchor: .center) } }
                }
            }
            if let m = choice, !m.efforts.isEmpty {
                Divider().padding(.horizontal, 14)
                section("思考强度", trailing: effort.map(TurnOptions.name) ?? "原生默认") {
                    Segments(values: m.efforts, selected: effort, marked: m.defaultEffort, title: TurnOptions.name) { value in
                        options.model = m.model; options.provider = m.provider; options.effort = value
                    }
                }
            }
            if let m = choice, !m.tiers.isEmpty {
                let tiers = ["__standard"] + m.tiers.filter { $0 != "__standard" }
                let current = options.serviceTier ?? info.serviceTier ?? "__standard"
                Divider().padding(.horizontal, 14)
                section("速度", trailing: options.serviceTier == nil ? "沿用" : nil) {
                    Segments(values: tiers, selected: tiers.contains(current) ? current : "__standard", marked: nil, title: Self.tierName,
                             symbol: { $0 == "__standard" ? nil : "bolt.fill" }) { value in
                        options.model = m.model; options.provider = m.provider; options.serviceTier = value
                    }
                }
            }
            if let m = choice, let provider = m.provider {
                Divider()
                VStack(alignment: .leading, spacing: 0) {
                    Button { withAnimation(.easeOut(duration: 0.15)) { pricing.toggle() } } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                                .rotationEffect(.degrees(pricing ? 90 : 0))
                            Text("自接模型单价")
                            Spacer()
                            Text(provider).foregroundStyle(.tertiary)
                        }.font(.system(size: 11)).foregroundStyle(.secondary).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    if pricing { PriceEditor(host:host,provider:provider,model:m.model).id(m.id) }
                }.padding(.horizontal, 14).padding(.vertical, 10)
            }
        }.frame(width: 320).background(scheme == .dark ? Color(white: 0.17) : Color(white: 0.99))
    }

    private var filtered: [ModelChoice] {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return info.models }
        return info.models.filter { [$0.label, $0.model, $0.provider ?? ""].contains { $0.localizedCaseInsensitiveContains(q) } }
    }
    private var groups: [(String, [ModelChoice])] {
        var order = [String](), buckets = [String: [ModelChoice]]()
        for m in filtered {
            let key = m.provider ?? ""
            if buckets[key] == nil { order.append(key) }
            buckets[key, default: []].append(m)
        }
        return order.map { ($0, buckets[$0]!) }
    }
    private var rowCount: Int { max(1, filtered.count) }

    private func section<Content: View>(_ title: String, trailing: String? = nil, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(title).font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
                Spacer()
                if let trailing { Text(trailing).font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.ink) }
            }
            content()
        }.padding(.horizontal, 14).padding(.vertical, 10)
    }

    private func modelRow(_ m: ModelChoice) -> some View {
        let selected = choice?.id == m.id
        let native = m.model == info.model && (info.provider == nil || m.provider == info.provider)
        return Button { options = native ? TurnOptions() : TurnOptions(provider: m.provider, model: m.model) } label: {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 5) {
                        Text(verbatim: m.label).font(.system(size: 12.5, weight: selected ? .semibold : .regular)).lineLimit(1)
                        if native { Badge(text: "当前") }
                        else if m.isDefault == true { Badge(text: "默认") }
                    }
                    if m.label.caseInsensitiveCompare(m.model) != .orderedSame {
                        Text(verbatim: m.model).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                if selected { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundStyle(Theme.ink) }
            }.padding(.horizontal, 8).frame(minHeight: 36).contentShape(Rectangle())
        }.buttonStyle(RowStyle(selected: selected)).id(m.id)
    }

    private struct Badge: View {
        let text: String
        var body: some View {
            Text(text).font(.system(size: 9.5, weight: .medium)).foregroundStyle(.secondary)
                .padding(.horizontal, 5).padding(.vertical, 1)
                .background(Color.primary.opacity(0.07), in: Capsule(style: .circular))
        }
    }

    private struct RowStyle: ButtonStyle {
        let selected: Bool
        func makeBody(configuration: Configuration) -> some View { Row(configuration: configuration, selected: selected) }
        private struct Row: View {
            let configuration: ButtonStyleConfiguration
            let selected: Bool
            @State private var hovering = false
            var body: some View {
                configuration.label
                    .background(Theme.ink.opacity(selected ? 0.12 : 0), in: RoundedRectangle(cornerRadius: 6))
                    .background(Color.primary.opacity(configuration.isPressed ? 0.09 : hovering ? 0.05 : 0), in: RoundedRectangle(cornerRadius: 6))
                    .onHover { hovering = $0 }
            }
        }
    }
}

/// Segmented choice with readable labels; `marked` adds a dot under the native default.
private struct Segments: View {
    let values: [String]
    let selected: String?
    let marked: String?
    let title: (String) -> String
    var symbol: (String) -> String? = { _ in nil }
    let select: (String) -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack(spacing: 2) {
            ForEach(values, id: \.self) { value in
                let on = value == selected
                Button { select(value) } label: {
                    VStack(spacing: 1) {
                        HStack(spacing: 2) {
                            if let symbol = symbol(value) { Image(systemName: symbol).font(.system(size: 8)) }
                            Text(title(value)).lineLimit(1).minimumScaleFactor(0.8)
                        }.font(.system(size: 11.5, weight: on ? .semibold : .regular))
                        Circle().fill(value == marked ? Color.secondary.opacity(on ? 0 : 0.6) : .clear).frame(width: 3, height: 3)
                    }.frame(maxWidth: .infinity).frame(height: 28)
                        .foregroundStyle(on ? Color.primary : .secondary)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: 6).fill(scheme == .dark ? Color(white: 0.32) : .white)
                                    .shadow(color: .black.opacity(0.12), radius: 1.5, y: 0.5)
                            }
                        }
                        .contentShape(Rectangle())
                }.buttonStyle(.plain).help(value == marked ? title(value) + "（模型默认）" : title(value))
                    .accessibilityLabel(title(value)).accessibilityAddTraits(on ? .isSelected : [])
            }
        }.padding(2).background(Color.primary.opacity(0.065), in: RoundedRectangle(cornerRadius: 8))
            .animation(.easeOut(duration: 0.12), value: selected)
    }
}
