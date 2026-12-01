import SwiftUI

/// One design language for every surface: colours, type, spacing, radii, shadows and motion.
/// Values come from the review of the interface: deep ink accent (not DeepSeek blue), neutrals
/// with a trace of blue, four layers (sidebar glass → content → cards → floating controls),
/// a 4 pt spacing grid, nested radii, and one spring curve.
enum Theme {
    // MARK: accent — deep ink indigo

    /// Accent used for selection, focus and primary actions. Kept to a few percent of the screen.
    static func accent(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.58, green: 0.64, blue: 0.86) : Color(red: 0.20, green: 0.24, blue: 0.42)
    }
    /// Accent tint for selected rows and highlights.
    static func accentSoft(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(red: 0.58, green: 0.64, blue: 0.86).opacity(0.16) : Color(red: 0.20, green: 0.24, blue: 0.42).opacity(0.09)
    }

    #if os(macOS)
    /// The accent for AppKit text (links, file chips), following light and dark mode.
    static let inkNS = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(red: 0.62, green: 0.68, blue: 0.90, alpha: 1) : NSColor(red: 0.24, green: 0.30, blue: 0.55, alpha: 1)
    }
    #endif
    /// The accent as one colour that follows light and dark mode (for tint and Color.accentColor uses).
    static let ink: Color = {
        #if os(macOS)
        return Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor(red: 0.58, green: 0.64, blue: 0.86, alpha: 1) : NSColor(red: 0.20, green: 0.24, blue: 0.42, alpha: 1)
        })
        #else
        return Color(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.58, green: 0.64, blue: 0.86, alpha: 1) : UIColor(red: 0.20, green: 0.24, blue: 0.42, alpha: 1)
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
