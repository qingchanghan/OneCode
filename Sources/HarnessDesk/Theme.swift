import SwiftUI

/// One design language for every surface: colours, type, spacing, radii, shadows and motion.
/// Values come from the review of the interface: deep ink accent (not DeepSeek blue), neutrals
/// with a trace of blue, four layers (sidebar glass → content → cards → floating controls),
/// a 4 pt spacing grid, nested radii, and one spring curve.
enum Theme {
    // MARK: accent — deep ink indigo

    /// Accent used for selection, focus and primary actions. Kept to a few percent of the screen.
    /// Every surface (buttons, links, selected rows, spinners, focus ring) uses this one colour.
    static func accent(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.56, green: 0.63, blue: 0.90) : Color(red: 0.20, green: 0.24, blue: 0.42)
    }
    /// Accent tint for selected rows and highlights.
    static func accentSoft(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.56, green: 0.63, blue: 0.90).opacity(0.16) : Color(red: 0.20, green: 0.24, blue: 0.42).opacity(0.09)
    }

    #if os(macOS)
    /// The accent for AppKit views (links, file chips, spinners), exact same colour as `accent`.
    static let inkNS = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(red: 0.56, green: 0.63, blue: 0.90, alpha: 1) : NSColor(red: 0.20, green: 0.24, blue: 0.42, alpha: 1)
    }
    #endif
    /// The accent as one colour that follows light and dark mode (for tint and Theme.ink uses).
    static let ink: Color = {
        #if os(macOS)
        return Color(nsColor: inkNS)
        #else
        return Color(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.56, green: 0.63, blue: 0.90, alpha: 1) : UIColor(red: 0.20, green: 0.24, blue: 0.42, alpha: 1)
        })
        #endif
    }()

    // MARK: neutrals

    static func canvas(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.055, green: 0.065, blue: 0.09) : .white          // #0E1117 / #FFFFFF
    }
    static func sidebar(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.075, green: 0.088, blue: 0.118) : Color(red: 0.965, green: 0.969, blue: 0.98)
    }
    static func subtle(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.06) : Color(red: 0.20, green: 0.24, blue: 0.42).opacity(0.055)
    }
    static func raised(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.10, green: 0.115, blue: 0.15) : Color(red: 0.973, green: 0.976, blue: 0.988)
    }
    static func border(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.09) : Color(red: 0.06, green: 0.09, blue: 0.16).opacity(0.10)
    }
    static func borderStrong(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.16) : Color(red: 0.06, green: 0.09, blue: 0.16).opacity(0.18)
    }

    // MARK: text

    static func text1(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.93, green: 0.94, blue: 0.96) : Color(red: 0.06, green: 0.09, blue: 0.16)
    }
    static func text2(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.68, green: 0.71, blue: 0.77) : Color(red: 0.28, green: 0.33, blue: 0.42)
    }
    static func text3(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.48, green: 0.52, blue: 0.59) : Color(red: 0.58, green: 0.63, blue: 0.71)
    }

    // MARK: status

    static func ok(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(red: 0.36, green: 0.77, blue: 0.49) : Color(red: 0.09, green: 0.64, blue: 0.29) }
    static func warn(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(red: 0.95, green: 0.68, blue: 0.32) : Color(red: 0.85, green: 0.47, blue: 0.02) }
    static func error(_ scheme: ColorScheme) -> Color { scheme == .dark ? Color(red: 0.95, green: 0.42, blue: 0.42) : Color(red: 0.86, green: 0.15, blue: 0.15) }
    static func running(_ scheme: ColorScheme) -> Color { accent(scheme) }

    // MARK: type

    /// 11 / 12 / 13 / 15 / 17 / 22, three weights only.
    enum Font {
        static let micro = SwiftUI.Font.system(size: 11)
        static let caption = SwiftUI.Font.system(size: 12)
        static let body = SwiftUI.Font.system(size: 13)
        static let title = SwiftUI.Font.system(size: 15, weight: .semibold)
        static let heading = SwiftUI.Font.system(size: 17, weight: .semibold)
        static let display = SwiftUI.Font.system(size: 22, weight: .semibold)
        static let mono = SwiftUI.Font.system(size: 12, design: .monospaced)
    }

    // MARK: geometry

    /// A 4 pt grid.
    enum Space {
        static let xxs: CGFloat = 2, xs: CGFloat = 4, s: CGFloat = 8, m: CGFloat = 12, l: CGFloat = 16, xl: CGFloat = 24, xxl: CGFloat = 32
    }
    /// Nested radii: container − padding = child.
    enum Radius {
        static let window: CGFloat = 14, card: CGFloat = 10, control: CGFloat = 8, chip: CGFloat = 6
    }
    enum Shadow {
        /// Two stacked, soft: floating cards and the composer.
        static func float(_ scheme: ColorScheme) -> (color: Color, radius: CGFloat, y: CGFloat) {
            (Color.black.opacity(scheme == .dark ? 0.45 : 0.10), 24, 8)
        }
        static func card(_ scheme: ColorScheme) -> (color: Color, radius: CGFloat, y: CGFloat) {
            (Color.black.opacity(scheme == .dark ? 0.28 : 0.05), 8, 2)
        }
    }

    // MARK: motion

    /// One spring for every state change: 180–240 ms, slight overshoot.
    /// Nil (no animation) when the system asks to reduce motion.
    static var spring: Animation? { reduceMotion ? nil : .timingCurve(0.2, 0.8, 0.2, 1, duration: 0.22) }
    static var quick: Animation? { reduceMotion ? nil : .timingCurve(0.2, 0.8, 0.2, 1, duration: 0.16) }
    static var reduceMotion: Bool {
        #if os(macOS)
        NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        #else
        UIAccessibility.isReduceMotionEnabled
        #endif
    }
}

extension View {
    /// Floating card: background, hairline border and a soft shadow that suits the scheme.
    func floatingCard(_ scheme: ColorScheme, radius: CGFloat = Theme.Radius.card, elevated: Bool = false) -> some View {
        let shadow = elevated ? Theme.Shadow.float(scheme) : Theme.Shadow.card(scheme)
        return self
            .background(Theme.raised(scheme), in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Theme.border(scheme), lineWidth: 0.8))
            .shadow(color: shadow.color, radius: shadow.radius, y: shadow.y)
    }

}

/// An accent-coloured spinning arc for running states. On macOS it is driven by Core Animation
/// on the compositor thread — zero SwiftUI frame invalidations and near-zero CPU (unlike SwiftUI
/// `repeatForever`), while matching our ink accent instead of AppKit's grey `ProgressView`.
struct AccentSpinner: View {
    var size: CGFloat = 12
    var lineWidth: CGFloat = 1.7
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        #if os(macOS)
        MacAccentSpinner(size: size, lineWidth: lineWidth)
            .frame(width: size, height: size)
        #else
        ProgressView().controlSize(.mini).tint(Theme.accent(scheme)).frame(width: size, height: size)
        #endif
    }
}

#if os(macOS)
private struct MacAccentSpinner: NSViewRepresentable {
    let size: CGFloat
    let lineWidth: CGFloat

    func makeNSView(context: Context) -> SpinnerView { SpinnerView(size: size, lineWidth: lineWidth) }
    func updateNSView(_ view: SpinnerView, context: Context) { view.applyColors() }

    final class SpinnerView: NSView {
        private let track = CAShapeLayer()
        private let arc = CAShapeLayer()
        private let diameter: CGFloat
        private let strokeWidth: CGFloat

        init(size: CGFloat, lineWidth: CGFloat) {
            self.diameter = size; self.strokeWidth = lineWidth
            super.init(frame: NSRect(x: 0, y: 0, width: size, height: size))
            wantsLayer = true
            let inset = lineWidth / 2 + 0.5
            let circle = CGPath(ellipseIn: CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2), transform: nil)
            for shape in [track, arc] {
                shape.frame = CGRect(x: 0, y: 0, width: size, height: size)
                shape.path = circle
                shape.fillColor = nil
                shape.lineWidth = lineWidth
                shape.lineCap = .round
                layer?.addSublayer(shape)
            }
            arc.strokeStart = 0
            arc.strokeEnd = Theme.reduceMotion ? 0.65 : 0.34
            applyColors()
            if !Theme.reduceMotion {
                let spin = CABasicAnimation(keyPath: "transform.rotation.z")
                spin.fromValue = 0
                spin.toValue = -CGFloat.pi * 2
                spin.duration = 0.85
                spin.repeatCount = .infinity
                spin.isRemovedOnCompletion = false
                arc.add(spin, forKey: "spin")
            }
        }
        required init?(coder: NSCoder) { fatalError() }

        override func viewDidChangeEffectiveAppearance() {
            super.viewDidChangeEffectiveAppearance()
            applyColors()
        }

        func applyColors() {
            effectiveAppearance.performAsCurrentDrawingAppearance {
                self.track.strokeColor = Theme.inkNS.withAlphaComponent(0.18).cgColor
                self.arc.strokeColor = Theme.inkNS.cgColor
            }
        }
    }
}
#endif
