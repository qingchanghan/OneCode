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
        let invalid = RelayError("请扫描或粘贴完整的 HTTPS 配对链接")
        guard var parts = URLComponents(string: link.trimmingCharacters(in: .whitespacesAndNewlines)),
              parts.scheme?.lowercased() == "https", let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil,
              ["", "/"].contains(parts.path), let fragment = parts.percentEncodedFragment else { throw invalid }
        var fields = URLComponents()
        fields.percentEncodedQuery = fragment
        func field(_ name: String) throws -> String {
            let items = fields.queryItems?.filter { $0.name == name } ?? []
            guard items.count == 1, let value = items[0].value, value.utf8.count == 43,
                  value.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else { throw invalid }
            return value
        }
        token = try field("t")
        guard let material = Data(base64URL: try field("k")), material.count == 32 else { throw invalid }
        key = SymmetricKey(data: material)
        parts.fragment = nil
        parts.path = "/rpc"
        guard let url = parts.url else { throw invalid }
        endpoint = url
    }
}

struct PhoneSession: Decodable, Hashable {
    let id, agent, title, project: String
    let updated: Double
    var identity: String { agent + "/" + id }
}

struct PhoneCatalog: Decodable {
    let host: String
    let sessions: [PhoneSession]
}

struct Command: Encodable {
    let op: String
    var agent: String?
    var id: String?
    var before: Int?
    var text: String?
    var expectedTurnId: String?
    var ts = Int(Date().timeIntervalSince1970)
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
    private static let network: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 65
        config.timeoutIntervalForResource = 70
        return URLSession(configuration: config, delegate: DirectRequest(), delegateQueue: nil)
    }()

    func call<T: Decodable>(_ command: Command, as type: T.Type) async throws -> T {
        let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let plaintext = try JSONEncoder().encode(command)
        let seal = try AES.GCM.seal(plaintext, using: pairing.key, authenticating: Data(("request." + id).utf8))
        guard let bytes = seal.combined else { throw RelayError("加密请求失败") }
        var req = URLRequest(url: pairing.endpoint)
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
        let body = try JSONDecoder().decode(ResultBody<T>.self, from: result)
        guard body.ok, let value = body.value else { throw RelayError(body.error ?? "开发机未确认请求") }
        return value
    }
}
