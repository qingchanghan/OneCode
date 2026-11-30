import AppKit
import SwiftUI

enum MacChrome {
    static let barHeight: CGFloat = 44
    static let readingWidth: CGFloat = 760
    static let sidebarInset: CGFloat = 8
    // AppKit positions the stoplights. Reserve their lane when the sidebar is closed.
    static let windowControlsInset: CGFloat = 84
    static let outline = Color.primary.opacity(0.18)
    static func processSurface(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(white: 0.15) : Color(.sRGB, red: 248/255, green: 249/255, blue: 250/255)
    }
}

// Only the header's background receives window gestures. Buttons remain ordinary
// SwiftUI controls, and selecting text in the conversation never moves the window.
private struct TitlebarDragArea: NSViewRepresentable {
    final class Surface: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override func mouseDown(with event: NSEvent) {
            guard let window else { return }
            if event.clickCount == 2 {
                switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
                case "Minimize": window.performMiniaturize(nil)
                case "None": break
                default: window.performZoom(nil)
                }
            } else { window.performDrag(with: event) }
        }
    }
    func makeNSView(context: Context) -> Surface { Surface() }
    func updateNSView(_ view: Surface, context: Context) {}
}

struct WorkspaceHeader<Trailing: View>: View {
    let sidebarVisible: Bool
    var title: String?
    var context: String?
    let toggleSidebar: () -> Void
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 10) {
            if !sidebarVisible { Button(action: toggleSidebar) { Image(systemName: "sidebar.left") }
                .buttonStyle(ChromeIconStyle()).accessibilityLabel("切换侧栏").help("切换侧栏") }
            if let title {
                VStack(alignment: .leading, spacing: 1) {
                    if let context { Text(verbatim: context).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1) }
                    Text(verbatim: title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
                }.allowsHitTesting(false)
            }
            Spacer(minLength: 8)
            trailing()
        }.padding(.leading, sidebarVisible ? 12 : MacChrome.windowControlsInset)
            .padding(.trailing, 14).frame(height: MacChrome.barHeight)
            .background { TitlebarDragArea() }
            .overlay(alignment: .bottom) { Divider().allowsHitTesting(false) }
    }
}

struct ChromeIconStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Icon(configuration: configuration) }
    private struct Icon: View {
        let configuration: ButtonStyleConfiguration
        @State private var hovering = false
        var body: some View {
            configuration.label.font(.system(size: 14, weight: .medium))
                .foregroundStyle(.secondary).frame(width: 28, height: 28)
                .background(Color.primary.opacity(configuration.isPressed ? 0.11 : hovering ? 0.065 : 0),
                            in: RoundedRectangle(cornerRadius: 6))
                .contentShape(Rectangle()).onHover { hovering = $0 }
        }
    }
}

struct SidebarTitlebar: View {
    let hide: () -> Void
    let back: () -> Void
    let forward: () -> Void
    let canBack, canForward: Bool
    var body: some View {
        HStack(spacing:2) {
            Button(action:hide) { Image(systemName:"sidebar.left") }.help("收起侧栏")
            Spacer()
            Button(action:back) { Image(systemName:"chevron.left") }.disabled(!canBack).help("上一个会话")
            Button(action:forward) { Image(systemName:"chevron.right") }.disabled(!canForward).help("下一个会话")
        }.buttonStyle(ChromeIconStyle()).padding(.leading,MacChrome.windowControlsInset)
            .padding(.trailing,8).frame(height: MacChrome.barHeight)
            .background { TitlebarDragArea() }
    }
}

struct SendCircleStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.colorScheme) private var scheme
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size: 15, weight: .semibold))
            .foregroundStyle(enabled ? Color.white : Color(white: 0.67))
            .frame(width: 30, height: 30)
            .background {
                Circle().fill(Color.black)
                    .overlay { if scheme == .dark { Circle().strokeBorder(.white.opacity(enabled ? 0.48 : 0.26), lineWidth: 1) } }
            }
            .contentShape(Circle()).scaleEffect(configuration.isPressed ? 0.94 : 1)
    }
}
