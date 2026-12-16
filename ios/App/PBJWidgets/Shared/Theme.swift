import SwiftUI

/// The colours of the theme chosen in the app's settings (src/widgets/theme.ts
/// sends them; they come from src/index.css). Before the app has sent one, the
/// widgets use the default beige theme.
struct PBJPalette: Decodable {
    var name: String
    var background: String
    var card: String
    var ink: String
    var muted: String
    var accent: String
    var accentInk: String
    var highlight: String
    var soft: String

    static let beige = PBJPalette(
        name: "beige", background: "#f2ede3", card: "#ded5c5", ink: "#191613", muted: "#6a5a47",
        accent: "#38452f", accentInk: "#f6f1e7", highlight: "#7c3b23", soft: "#c6b79e"
    )

    static var current: PBJPalette {
        guard let json = WidgetStore.defaults?.string(forKey: WidgetStore.themeKey),
              let data = json.data(using: .utf8),
              let palette = try? JSONDecoder().decode(PBJPalette.self, from: data) else { return .beige }
        return palette
    }
}

/// The widgets' colours, read fresh each time a widget is drawn so a theme
/// change in the app shows on the next refresh.
enum PBJTheme {
    private static func pick(_ key: KeyPath<PBJPalette, String>) -> Color {
        color(hex: PBJPalette.current[keyPath: key]) ?? color(hex: PBJPalette.beige[keyPath: key]) ?? .gray
    }

    static var isDark: Bool { PBJPalette.current.name == "dark" }
    static var background: Color { pick(\.background) }
    static var card: Color { pick(\.card) }
    static var ink: Color { pick(\.ink) }
    static var muted: Color { pick(\.muted) }
    /// Ticks, buttons and progress: the theme's accent colour.
    static var moss: Color { pick(\.accent) }
    /// Text and icons drawn on top of the accent colour.
    static var onAccent: Color { pick(\.accentInk) }
    /// Warm highlights, such as a period day.
    static var rose: Color { pick(\.highlight) }
    static var sand: Color { pick(\.soft) }

    static func color(hex: String?) -> Color? {
        guard let hex, hex.count == 7, hex.hasPrefix("#"),
              let value = Int(hex.dropFirst(), radix: 16) else { return nil }
        return Color(
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255
        )
    }
}

extension View {
    /// The widget background, in the style iOS 17+ requires.
    func pbjBackground() -> some View {
        self
            .environment(\.colorScheme, PBJTheme.isDark ? .dark : .light)
            .containerBackground(for: .widget) { PBJTheme.background }
    }
}

/// Shown before the app has shared any data, and after signing out.
struct LockedWidgetView: View {
    var message: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: "arrow.up.forward.app.fill")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(PBJTheme.moss)
                .widgetAccentable()
            Spacer(minLength: 0)
            Text(message)
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .foregroundStyle(PBJTheme.ink)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

/// A round tick box drawn the same way everywhere.
struct TickMark: View {
    var done: Bool
    var size: CGFloat = 20

    var body: some View {
        ZStack {
            Circle()
                .strokeBorder(done ? PBJTheme.moss : PBJTheme.muted.opacity(0.6), lineWidth: 1.5)
                .background(Circle().fill(done ? PBJTheme.moss : Color.clear))
            if done {
                Image(systemName: "checkmark")
                    .font(.system(size: size * 0.5, weight: .bold))
                    .foregroundStyle(PBJTheme.onAccent)
            }
        }
        .frame(width: size, height: size)
        .widgetAccentable()
    }
}
