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
    @State private var token: ConnectionToken?
    @State private var notice = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("手机连接", systemImage: "iphone").font(.title2.weight(.semibold))
            if let token {
                Text(token.origin).font(.callout.monospaced()).foregroundStyle(.secondary)
                Text("将令牌粘贴到 iPhone 的「连接开发机」。配对后，App 会从钥匙串自动连接。")
                Button("复制连接令牌") {
                    let board = NSPasteboard.general
                    board.clearContents()
                    board.setString(token.portable, forType: .string)
                    notice = "令牌已复制，可粘贴到自己的 iPhone。"
                }.buttonStyle(.borderedProminent)
            } else { Text("导入中转配对时生成的 phone.url，可在这里复制个人连接令牌。") }
            if !notice.isEmpty { Text(notice).font(.caption).foregroundStyle(.secondary) }
            HStack {
                Button("导入配对文件…") {
                    let panel = NSOpenPanel()
                    panel.canChooseDirectories = false
                    guard panel.runModal() == .OK, let url = panel.url else { return }
                    do { try MacPairing.save(String(contentsOf: url, encoding: .utf8)); token = try MacPairing.read(); notice = "" }
                    catch { notice = error.localizedDescription }
                }
                Spacer(); Button("完成") { dismiss() }.keyboardShortcut(.defaultAction)
            }
        }.padding(24).frame(width: 400)
        .onAppear { do { token = try MacPairing.read() } catch { notice = error.localizedDescription } }
    }
}
