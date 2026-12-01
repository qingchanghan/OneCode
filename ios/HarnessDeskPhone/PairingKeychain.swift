import Foundation
import Security

enum PairingKeychain {
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "HarnessDesk.phone.pairing",
         kSecAttrAccount as String: "active-relay"]
    }

    static func read() throws -> String? {
        var request = query
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        // -34018 (missing entitlement) happens in unsigned simulator builds: nothing stored.
        if status == errSecItemNotFound || status == errSecMissingEntitlement { return nil }
        if status == errSecInteractionNotAllowed { throw RelayError("暂时无法读取配对信息，请解锁 iPhone 后重试") }
        guard status == errSecSuccess, let bytes = item as? Data, let link = String(data: bytes, encoding: .utf8)
        else { throw RelayError("无法读取钥匙串中的配对信息（\(status)），请重新配对") }
        return link
    }

    static func remove() { SecItemDelete(query as CFDictionary) }

    static func save(_ link: String) throws {
        let attributes: [String: Any] = [kSecValueData as String: Data(link.utf8),
                                         kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw RelayError("配对信息未能存入钥匙串") }
    }
}
