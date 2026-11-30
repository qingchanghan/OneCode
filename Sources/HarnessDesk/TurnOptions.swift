import SwiftUI
import AppKit
import UniformTypeIdentifiers
import ImageIO

struct DraftImage: Identifiable, Encodable {
    var id = UUID()
    let name, mediaType, data: String
    enum CodingKeys: String, CodingKey { case name, mediaType, data }
    static func read(_ url: URL) throws -> DraftImage {
        let maxBytes = 6 * 1024 * 1024
        guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= maxBytes else {
            throw ClientError.message("单张图片超过 6 MiB")
        }
        let bytes = try Data(contentsOf: url)
        guard bytes.count <= maxBytes, let source = CGImageSourceCreateWithData(bytes as CFData,nil),
              let uti = CGImageSourceGetType(source), let mime = UTType(uti as String)?.preferredMIMEType,
              ["image/png","image/jpeg","image/webp","image/gif"].contains(mime) else { throw ClientError.message("请选择 PNG、JPEG、WebP 或 GIF 图片") }
        return DraftImage(name: url.lastPathComponent,mediaType: mime,data: bytes.base64EncodedString())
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
    private let labels=["输入","输出","缓存读取","普通缓存写入","5 分钟写入（可选）","60 分钟写入（可选）"]
    var body: some View {
        VStack(alignment:.leading) {
            Text("每百万 token 单价").font(.caption)
            TextField("币种，例如 USD", text:$currency)
            ForEach(labels.indices,id:\.self) { i in
                HStack { Text(labels[i]); Spacer(); TextField("单价",text:$fields[i]).frame(width:95) }
            }
            TextField("RTH 服务 ID",text:$serviceID)
            Button("用 maas 读取此规格") { Task { await fetchMarket() } }.disabled(busy || serviceID.isEmpty)
            if !feedback.isEmpty { Text(feedback).font(.caption).textSelection(.enabled) }
            Button("保存此模型单价") { Task { await save() } }.disabled(busy)
        }.task {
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
    private var choice: ModelChoice? { options.selected(in:info) }
    private var effort: String? { options.effectiveEffort(info,choice) }

    var body: some View {
        VStack(spacing:12) {
            HStack {
                if let m = choice, !m.tiers.isEmpty {
                    Menu {
                        let tier = options.serviceTier ?? info.serviceTier
                        ForEach(["__standard"]+m.tiers.filter { $0 != "__standard" },id:\.self) { id in
                            Button { options.model=m.model;options.provider=m.provider;options.serviceTier=id } label: {
                                let name = ["__standard":"标准","priority":"快速","fast":"快速","ultrafast":"超快"][id] ?? id
                                if tier == id { Label(name,systemImage:"checkmark") } else { Text(name) }
                            }
                        }
                    } label: { Image(systemName:"bolt") }.menuStyle(.borderlessButton).fixedSize().help("选择速度").accessibilityLabel("选择速度")
                }
                Spacer()
                Text(effort.map(TurnOptions.name) ?? "原生默认").font(.headline).foregroundStyle(Color.accentColor)
                Spacer()
                Button { options = TurnOptions() } label: { Image(systemName:"arrow.counterclockwise") }
                    .buttonStyle(.plain).help("恢复原生设置").accessibilityLabel("恢复原生设置")
            }
            Menu {
                Button("沿用原生设置") { options = TurnOptions() }
                Divider()
                ForEach(info.models) { m in
                    Button { options = TurnOptions(provider:m.provider,model:m.model) } label: {
                        let label = [m.provider,m.label].compactMap{$0}.joined(separator:" / ")
                        if choice?.id == m.id { Label(label,systemImage:"checkmark") } else { Text(label) }
                    }
                }
            } label: { Text(choice?.label ?? info.model ?? "选择模型").lineLimit(1) }
                .menuStyle(.borderlessButton).fixedSize().accessibilityLabel("选择模型")
            if let m = choice, !m.efforts.isEmpty {
                EffortTrack(levels:m.efforts,selected:effort) { value in
                    options.model=m.model; options.provider=m.provider; options.effort=value
                }
            }
            if let m=choice,let provider=m.provider {
                DisclosureGroup("自接模型单价") { PriceEditor(host:host,provider:provider,model:m.model).id(m.id) }.font(.caption)
            }
        }.padding(14).frame(width:274)
    }
}

private struct EffortTrack: View {
    let levels: [String]
    let selected: String?
    let select: (String) -> Void
    var body: some View {
        GeometryReader { geo in
            let unit = geo.size.width / CGFloat(levels.count)
            let position = levels.firstIndex { $0 == selected }
            ZStack(alignment:.leading) {
                Capsule().fill(Color.primary.opacity(0.10))
                if let position {
                    Capsule().fill(Color.accentColor).frame(width:unit * (CGFloat(position)+0.5) + 9)
                }
                HStack(spacing:0) {
                    ForEach(levels,id:\.self) { level in
                        Button { select(level) } label: {
                            Circle().fill(level == selected ? .white : .secondary.opacity(0.55))
                                .frame(width:level == selected ? 17 : 4,height:level == selected ? 17 : 4)
                                .shadow(color:.black.opacity(level == selected ? 0.15 : 0),radius:1)
                                .frame(maxWidth:.infinity,maxHeight:.infinity).contentShape(Rectangle())
                        }.buttonStyle(.plain).help(TurnOptions.name(level)).accessibilityLabel(TurnOptions.name(level))
                         .accessibilityAddTraits(level == selected ? .isSelected : [])
                    }
                }
            }.simultaneousGesture(DragGesture(minimumDistance:3).onChanged { drag in
                select(levels[max(0,min(levels.count-1,Int(drag.location.x / unit)))])
            })
        }.frame(height:24)
    }
}
