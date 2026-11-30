import Foundation

/// A portable credential for the existing relay authorization and end-to-end key.
struct ConnectionToken {
    let origin: String
    let token: String
    let secret: String

    init?(_ input: String) {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let location: String, bearer: String, key: String
        if text.hasPrefix("HD1.") {
            let parts = text.components(separatedBy: ".")
            guard parts.count == 4, let bytes = Self.decode(parts[1]),
                  let value = String(data: bytes, encoding: .utf8) else { return nil }
            location = value; bearer = parts[2]; key = parts[3]
        } else {
            guard var url = URLComponents(string: text), let fragment = url.fragment else { return nil }
            var fields = URLComponents()
            fields.query = fragment
            let items = fields.queryItems ?? []
            let tokens = items.filter { $0.name == "t" }, secrets = items.filter { $0.name == "k" }
            guard tokens.count == 1, secrets.count == 1, let t = tokens[0].value, let k = secrets[0].value else { return nil }
            url.fragment = nil
            guard let address = url.string else { return nil }
            location = address; bearer = t; key = k
        }
        guard var url = URLComponents(string: location), url.scheme?.lowercased() == "https",
              url.host?.isEmpty == false, url.user == nil, url.password == nil, url.query == nil,
              url.fragment == nil, ["", "/"].contains(url.path),
              [bearer, key].allSatisfy({ $0.utf8.count == 43 && Self.decode($0)?.count == 32 }) else { return nil }
        url.path = ""
        guard let address = url.url?.absoluteString else { return nil }
        origin = address; token = bearer; secret = key
    }

    var portable: String { "HD1." + Self.encode(Data(origin.utf8)) + "." + token + "." + secret }
    static func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    static func decode(_ text: String) -> Data? {
        guard !text.isEmpty, text.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 }) else { return nil }
        let base = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return Data(base64Encoded: base + String(repeating: "=", count: (4 - base.count % 4) % 4))
    }
}
