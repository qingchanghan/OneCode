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

struct TurnSettings: View {
    let info: NativeInfo
    let host: String
    @Binding var options: TurnOptions
    private var choice: ModelChoice? {
        let model = options.model ?? info.model, provider = options.provider ?? info.provider
        return info.models.first { $0.model == model && (provider == nil || $0.provider == provider) }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("下一轮设置").font(.headline)
            Text("随下次发送生效，原生会话会沿用已选模型和速度。").font(.caption).foregroundStyle(.secondary)
            Picker("模型", selection: Binding(get: { choice?.id ?? "" }, set: { id in
                let m = info.models.first { $0.id == id }
                options = TurnOptions(provider:m?.provider, model:m?.model)
            })) {
                Text("沿用原生设置").tag("")
                ForEach(info.models) { m in Text([m.provider,m.label].compactMap{$0}.joined(separator:" / ")).tag(m.id) }
            }
            if let choice {
                if !choice.efforts.isEmpty {
                    Picker("思考强度", selection: Binding(get: { options.effort ?? "" },set:{ value in
                        options.model=choice.model; options.provider=choice.provider; options.effort=value.isEmpty ? nil : value
                    })) {
                        Text("原生默认").tag("")
                        ForEach(choice.efforts,id:\.self) { Text($0).tag($0) }
                    }
                }
                if !choice.tiers.isEmpty {
                    Picker("速度", selection: Binding(get:{options.serviceTier ?? ""},set:{ value in
                        options.model=choice.model; options.serviceTier=value.isEmpty ? nil : value
                    })) {
                        Text("沿用原生设置").tag("")
                        Text("标准（清除加速）").tag("__standard")
                        ForEach(choice.tiers,id:\.self){Text($0).tag($0)}
                    }
                }
            }
            if let choice, let provider = choice.provider {
                DisclosureGroup("自接模型单价") { PriceEditor(host:host,provider:provider,model:choice.model).id(choice.id) }
            }
            if options != TurnOptions() { Button("清除下一轮设置") { options=TurnOptions() } }
        }.padding(16).frame(width:350)
    }
}
