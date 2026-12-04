import CryptoKit
import Foundation

struct RelayError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}

private extension Data {
    init?(base64URL text: String) {
        var value = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        value += String(repeating: "=", count: (4 - value.count % 4) % 4)
        self.init(base64Encoded: value)
    }

    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

struct Pairing {
    let endpoint: URL
    let token: String
    let key: SymmetricKey

    init(link: String) throws {
        guard let value = ConnectionToken(link), let material = ConnectionToken.decode(value.secret),
              let url = URL(string: value.origin + "/rpc") else { throw RelayError("请输入完整连接令牌或配对链接") }
        token = value.token
        key = SymmetricKey(data: material)
        endpoint = url
    }
}

struct PhoneSession: Codable, Hashable, LibrarySession {
    let id, agent, title, project: String
    let updated: Double
    let archived, subagent: Bool?
    /// Replying right now (the host checks recently active conversations when listing).
    var running: Bool? = nil
    var target: String? = nil
    var machine: String? = nil
    var identity: String { [target ?? "default",agent,id].joined(separator:"/") }
}

struct PhoneCatalog: Codable {
    let host: String
    let sessions: [PhoneSession]
    func routed(_ target:String) -> [PhoneSession] {
        sessions.map { row in var copy=row; copy.target=target; copy.machine=host; return copy }
    }
}

struct MachineRoute: Decodable, Identifiable { let id, name: String; let online: Bool }
private struct Routes: Decodable { let hosts: [MachineRoute] }
struct PhoneImage: Encodable { let name, mediaType, data: String }
struct Command: Encodable {
    let op: String
    var agent: String?
    var id: String?
    var before: Int?
    var after: String?
    var text: String?
    var expectedTurnId: String?
    var target: String?
    var images: [PhoneImage]?
    var options: [String:String]?
    var project: String?
    var attachmentId: String?
    var itemId: String?
    var queueAction: String?
    var index, part: Int?
    var ts = Int(Date().timeIntervalSince1970)
    /// Ask the host for compressed replies (understood by hosts from 0.6.1; older ones ignore it).
    var zip = 1
}

private struct Envelope: Codable { let id, box: String }
private struct ResultBody<Value: Decodable>: Decodable {
    let ok: Bool
    let value: Value?
    let error: String?
}

private final class DirectRequest: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct PhoneRelay {
    let pairing: Pairing
    var target = "default"
    func routed(_ id:String?) -> Self { var copy=self; copy.target=id ?? target; return copy }
    private static let network: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 65
        config.timeoutIntervalForResource = 200
        return URLSession(configuration: config, delegate: DirectRequest(), delegateQueue: nil)
    }()

    func machines() async throws -> [MachineRoute] {
        var req=URLRequest(url:pairing.endpoint.deletingLastPathComponent().appendingPathComponent("hosts"))
        req.setValue("Bearer "+pairing.token,forHTTPHeaderField:"Authorization")
        let (data,response)=try await Self.network.data(for:req)
        guard let http=response as? HTTPURLResponse else { throw RelayError("中转没有返回主机列表") }
        if http.statusCode==404 { return [MachineRoute(id:"default",name:"默认开发机",online:true)] }
        guard http.statusCode==200 else { throw RelayError("无法读取中转主机列表") }
        return try JSONDecoder().decode(Routes.self,from:data).hosts
    }
    func call<T: Decodable>(_ command: Command, as type: T.Type) async throws -> T {
        let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        var command=command
        command.target=target
        let plaintext = try JSONEncoder().encode(command)
        let seal = try AES.GCM.seal(plaintext, using: pairing.key, authenticating: Data(("request." + id).utf8))
        guard let bytes = seal.combined else { throw RelayError("加密请求失败") }
        var components=URLComponents(url:pairing.endpoint,resolvingAgainstBaseURL:false)!
        components.queryItems=[URLQueryItem(name:"target",value:target)]
        var req = URLRequest(url: components.url!)
        req.timeoutInterval=command.op=="create" ? 195 : 65
        req.httpMethod = "POST"
        req.setValue("Bearer " + pairing.token, forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(Envelope(id: id, box: bytes.base64URL))
        let (data, response) = try await Self.network.data(for: req)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: break
        case 401: throw RelayError("配对凭据已失效，请重新配对")
        case 503: throw RelayError("开发机离线")
        default: throw RelayError("请求未确认，请刷新会话后核对结果")
        }
        let packet = try JSONDecoder().decode(Envelope.self, from: data)
        guard packet.id == id, let encoded = Data(base64URL: packet.box) else { throw RelayError("中转响应编号或格式无效") }
        let result = try AES.GCM.open(AES.GCM.SealedBox(combined: encoded), using: pairing.key,
                                      authenticating: Data(("response." + id).utf8))
        // Replies to "zip" requests may be raw DEFLATE behind a NUL byte.
        var plain = result
        if plain.first == 0 {
            guard let inflated = try? (plain.dropFirst() as NSData).decompressed(using: .zlib) as Data else {
                throw RelayError("回复解压失败")
            }
            plain = inflated
        }
        let body = try JSONDecoder().decode(ResultBody<T>.self, from: plain)
        guard body.ok, let value = body.value else { throw RelayError(body.error ?? "开发机未确认请求") }
        return value
    }

    /// Raw JSON RPC over the exact same AES-256-GCM + raw DEFLATE E2EE relay channel for the shared React/TS WebView shell.
    func callRaw(_ payload: [String: Any]) async throws -> Any {
        let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        var cmd = payload
        cmd["target"] = target
        cmd["ts"] = Int(Date().timeIntervalSince1970)
        cmd["zip"] = 1
        let plaintext = try JSONSerialization.data(withJSONObject: cmd)
        let seal = try AES.GCM.seal(plaintext, using: pairing.key, authenticating: Data(("request." + id).utf8))
        guard let bytes = seal.combined else { throw RelayError("加密请求失败") }
        var components = URLComponents(url: pairing.endpoint, resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "target", value: target)]
        var req = URLRequest(url: components.url!)
        req.timeoutInterval = (cmd["op"] as? String) == "create" ? 195 : 65
        req.httpMethod = "POST"
        req.setValue("Bearer " + pairing.token, forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(Envelope(id: id, box: bytes.base64URL))
        let (data, response) = try await Self.network.data(for: req)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: break
        case 401: throw RelayError("配对凭据已失效，请重新配对")
        case 503: throw RelayError("开发机离线")
        default: throw RelayError("请求未确认，请刷新会话后核对结果")
        }
        let packet = try JSONDecoder().decode(Envelope.self, from: data)
        guard packet.id == id, let encoded = Data(base64URL: packet.box) else { throw RelayError("中转响应编号或格式无效") }
        let result = try AES.GCM.open(AES.GCM.SealedBox(combined: encoded), using: pairing.key,
                                      authenticating: Data(("response." + id).utf8))
        var plain = result
        if plain.first == 0 {
            guard let inflated = try? (plain.dropFirst() as NSData).decompressed(using: .zlib) as Data else {
                throw RelayError("回复解压失败")
            }
            plain = inflated
        }
        guard let obj = try JSONSerialization.jsonObject(with: plain) as? [String: Any] else {
            throw RelayError("中转返回格式无效")
        }
        guard (obj["ok"] as? Bool) == true, let value = obj["value"] else {
            throw RelayError((obj["error"] as? String) ?? "开发机未确认请求")
        }
        return value
    }
}
