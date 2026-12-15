import SwiftUI

/// The app's default beige theme (src/index.css), so widgets look like PB&J.
enum PBJTheme {
    static let background = Color(red: 0.961, green: 0.941, blue: 0.910)   // warm paper
    static let card = Color(red: 0.988, green: 0.976, blue: 0.957)
    static let ink = Color(red: 0.231, green: 0.184, blue: 0.165)          // dark brown text
    static let muted = Color(red: 0.231, green: 0.184, blue: 0.165).opacity(0.55)
    static let moss = Color(red: 0.549, green: 0.569, blue: 0.424)         // #8C916C
    static let rose = Color(red: 0.784, green: 0.608, blue: 0.608)         // #C89B9B
    static let sand = Color(red: 0.780, green: 0.686, blue: 0.580)         // #C7AF94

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
        containerBackground(for: .widget) { PBJTheme.background }
    }
}

/// Shown when the app has not shared any data, or the account is signed out.
struct LockedWidgetView: View {
    var message: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: "lock.fill")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(PBJTheme.moss)
                .widgetAccentable()
            Spacer(minLength: 0)
            Text(message)
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .foregroundStyle(PBJTheme.ink)
            Text("Open PB&J")
                .font(.system(size: 11, weight: .medium, design: .rounded))
                .foregroundStyle(PBJTheme.muted)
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
                    .foregroundStyle(.white)
            }
        }
        .frame(width: size, height: size)
        .widgetAccentable()
    }
}
