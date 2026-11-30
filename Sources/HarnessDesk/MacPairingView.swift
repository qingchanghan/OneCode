import SwiftUI
import Security
import AppKit

enum MacPairing {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "dev.harnessdesk.mac.mobile-pairing",
        kSecAttrAccount as String: "relay"
    ]

    static func save(_ input: String) throws {
        guard let value = ConnectionToken(input) else { throw ClientError.message("连接令牌或配对文件格式无效。") }
        let attributes: [String: Any] = [kSecValueData as String: Data(value.portable.utf8)]
        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
        }
        if status != errSecSuccess { throw ClientError.message("保存至 Mac 钥匙串失败（\(status)）。") }
    }

    static func read() throws -> ConnectionToken? {
        var q = query
        q[kSecReturnData as String] = true
        var data: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &data)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = data as? Data, let raw = String(data: bytes, encoding: .utf8),
              let token = ConnectionToken(raw) else { throw ClientError.message("无法读取 Mac 钥匙串中的令牌。") }
        return token
    }
}

struct MacPairingView: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            PairingPanel()
            HStack { Spacer(); Button("完成") { dismiss() }.keyboardShortcut(.defaultAction) }
        }.padding(22).frame(width: 460)
    }
}
