import SwiftUI

/// Sidebar and chrome backing: the system's own blur material, so the window tints it, the
/// wallpaper shows through slightly and dark mode looks like a native Mac app rather than flat grey.
struct Vibrancy: NSViewRepresentable {
    var material: NSVisualEffectView.Material = .sidebar
    var blending: NSVisualEffectView.BlendingMode = .behindWindow
    var active = true

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = material
        view.blendingMode = blending
        view.state = active ? .followsWindowActiveState : .inactive
        return view
    }
    func updateNSView(_ view: NSVisualEffectView, context: Context) {
        view.material = material
        view.blendingMode = blending
        view.state = active ? .followsWindowActiveState : .inactive
    }
}

extension View {
    /// Places a light layer of the canvas colour over the material, so text contrast stays readable.
    func sidebarBackdrop(_ scheme: ColorScheme) -> some View {
        background {
            Vibrancy(material: .sidebar)
                .overlay(Theme.sidebar(scheme).opacity(scheme == .dark ? 0.55 : 0.42))
                .ignoresSafeArea()
        }
    }

    /// Uses macOS overlay thin scrollbars that only appear while scrolling (Item 22),
    /// unless the user explicitly chose "Always" in System Settings → Appearance → Show scroll bars.
    func overlayScrollbars() -> some View {
        background(OverlayScrollerAccessor().allowsHitTesting(false))
    }
}

private struct OverlayScrollerAccessor: NSViewRepresentable {
    func makeNSView(context: Context) -> Probe { Probe() }
    // Never mutate NSScrollView during updateNSView: calling scrollerStyle triggers tile() -> layout loop.
    func updateNSView(_ view: Probe, context: Context) {}

    final class Probe: NSView {
        private var applied = false
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard !applied, window != nil else { return }
            applied = true
            DispatchQueue.main.async { [weak self] in self?.apply() }
        }
        func apply() {
            let pref = UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain)?["AppleShowScrollBars"] as? String
            guard pref != "Always" else { return }
            let configure: (NSScrollView) -> Void = { sv in
                if sv.scrollerStyle != .overlay { sv.scrollerStyle = .overlay }
                if !sv.autohidesScrollers { sv.autohidesScrollers = true }
            }
            if let sv = enclosingScrollView { configure(sv); return }
            var cur = superview
            for _ in 0..<4 {
                if let sv = cur as? NSScrollView { configure(sv); return }
                if let sv = cur?.subviews.first(where: { $0 is NSScrollView }) as? NSScrollView { configure(sv); return }
                cur = cur?.superview
            }
        }
    }
}
