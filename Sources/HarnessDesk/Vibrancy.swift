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
}
