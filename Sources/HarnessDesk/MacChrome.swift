import AppKit
import SwiftUI

enum MacChrome {
    static let barHeight: CGFloat = 44
    static let readingWidth: CGFloat = 780
    static let sidebarInset: CGFloat = 8
    // AppKit positions the stoplights. Reserve their lane when the sidebar is closed.
    static let windowControlsInset: CGFloat = 84
    static let outline = Color.primary.opacity(0.18)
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

struct WorkspaceHeader<Subtitle: View, Trailing: View>: View {
    let sidebarVisible: Bool
    var title: String?
    let toggleSidebar: () -> Void
    let subtitle: Subtitle
    let trailing: Trailing
    /// Content is scrolled beneath: show a hairline and a faint shadow; otherwise the bar blends in.
    var scrolled = true

    init(sidebarVisible: Bool, title: String? = nil, toggleSidebar: @escaping () -> Void, scrolled: Bool = true,
         @ViewBuilder subtitle: () -> Subtitle, @ViewBuilder trailing: () -> Trailing) {
        self.sidebarVisible = sidebarVisible; self.title = title; self.toggleSidebar = toggleSidebar; self.scrolled = scrolled
        self.subtitle = subtitle(); self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: 10) {
            if !sidebarVisible { Button(action: toggleSidebar) { Image(systemName: "sidebar.left") }
                .buttonStyle(ChromeIconStyle()).accessibilityLabel("显示侧栏").help("显示侧栏 (⌃⌘S)") }
            if let title {
                VStack(alignment: .leading, spacing: 5) {
                    Text(verbatim: title).font(Theme.Font.title).lineLimit(1)
                    subtitle.font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                }.allowsHitTesting(false)
            }
            Spacer(minLength: 8)
            trailing
        }.padding(.leading, sidebarVisible ? 16 : MacChrome.windowControlsInset)
            // Extra top breathing room under the frameless titlebar so the title never hugs the window top edge.
            .padding(.trailing, 12)
            .padding(.top, Subtitle.self == EmptyView.self ? 4 : 12)
            .padding(.bottom, Subtitle.self == EmptyView.self ? 0 : 8)
            .frame(height: Subtitle.self == EmptyView.self ? MacChrome.barHeight : 66)
            .background { TitlebarDragArea() }
            // Opaque, so nothing scrolled beneath shows through the title.
            .background(HeaderFill())
            .overlay(alignment: .bottom) { HeaderRule(visible: scrolled) }
            .shadow(color: .black.opacity(scrolled ? 0.04 : 0), radius: 3, y: 2)
            .zIndex(1)
    }
}

extension WorkspaceHeader where Subtitle == EmptyView {
    init(sidebarVisible: Bool, title: String? = nil, toggleSidebar: @escaping () -> Void, @ViewBuilder trailing: () -> Trailing) {
        self.init(sidebarVisible: sidebarVisible, title: title, toggleSidebar: toggleSidebar, subtitle: { EmptyView() }, trailing: trailing)
    }
}

struct ChromeIconStyle: ButtonStyle {
    var active = false
    func makeBody(configuration: Configuration) -> some View { Icon(configuration: configuration, active: active) }
    private struct Icon: View {
        let configuration: ButtonStyleConfiguration
        let active: Bool
        @State private var hovering = false
        @Environment(\.isEnabled) private var enabled
        var body: some View {
            configuration.label.font(.system(size: 14, weight: .medium))
                .foregroundStyle(active ? Color.primary : .secondary).opacity(enabled ? 1 : 0.4).frame(width: 28, height: 28)
                .background(Color.primary.opacity(configuration.isPressed ? 0.11 : active ? 0.085 : hovering ? 0.065 : 0),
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
    var active = true
    @Environment(\.colorScheme) private var scheme
    func makeBody(configuration: Configuration) -> some View {
        // Accent fill when there is something to send; a quiet disc otherwise. Springs back when pressed.
        let fill: Color = active ? Theme.accent(scheme) : Color.primary.opacity(0.09)
        let ink: Color = active ? (scheme == .dark ? Color(red: 0.06, green: 0.08, blue: 0.14) : .white) : Color.primary.opacity(0.32)
        return configuration.label.font(.system(size: 14, weight: .semibold))
            .foregroundStyle(ink)
            .frame(width: 30, height: 30)
            .background(Circle().fill(fill))
            .shadow(color: active ? Theme.accent(scheme).opacity(scheme == .dark ? 0 : 0.28) : .clear, radius: 6, y: 2)
            .contentShape(Circle()).scaleEffect(configuration.isPressed ? 0.88 : 1)
            .animation(Theme.quick, value: configuration.isPressed)
            .animation(Theme.quick, value: active)
    }
}

private struct HeaderRule: View {
    let visible: Bool
    @Environment(\.colorScheme) private var scheme
    var body: some View { Theme.border(scheme).frame(height: 1).opacity(visible ? 1 : 0).allowsHitTesting(false) }
}

private struct HeaderFill: View {
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        Rectangle().fill(.ultraThinMaterial)
            .overlay(Theme.canvas(scheme).opacity(scheme == .dark ? 0.78 : 0.86))
    }
}
