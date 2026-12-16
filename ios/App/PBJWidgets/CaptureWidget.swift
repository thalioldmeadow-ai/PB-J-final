import SwiftUI
import WidgetKit
import AppIntents

/// Quick capture: opens the capture box, which files a task, note, expense,
/// workout or meal from one line. Shows no personal data, so it is the same
/// whether or not the phone is locked.
struct CaptureWidget: Widget {
    let kind = "PBJCapture"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: CaptureProvider()) { entry in
            CaptureWidgetView().pbjBackground()
        }
        .configurationDisplayName("Quick capture")
        .description("One tap to the capture box: tasks, notes, spending and more.")
        .supportedFamilies([.systemSmall, .accessoryCircular])
    }
}

struct CaptureEntry: TimelineEntry {
    let date: Date
}

struct CaptureProvider: TimelineProvider {
    func placeholder(in context: Context) -> CaptureEntry { CaptureEntry(date: Date()) }

    func getSnapshot(in context: Context, completion: @escaping (CaptureEntry) -> Void) {
        completion(CaptureEntry(date: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<CaptureEntry>) -> Void) {
        completion(Timeline(entries: [CaptureEntry(date: Date())], policy: .never))
    }
}

enum CaptureLink {
    static let url = PBJLink.open("/ai-coach", ["capture": "1"])
}

struct CaptureWidgetView: View {
    @Environment(\.widgetFamily) private var family

    var body: some View {
        Group {
            if family == .accessoryCircular {
                ZStack {
                    AccessoryWidgetBackground()
                    Image(systemName: "plus")
                        .font(.system(size: 22, weight: .bold))
                        .widgetAccentable()
                }
                .accessibilityLabel("Capture in PB&J")
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Image(systemName: "plus")
                        .font(.system(size: 20, weight: .bold))
                        .foregroundStyle(PBJTheme.onAccent)
                        .frame(width: 40, height: 40)
                        .background(Circle().fill(PBJTheme.moss))
                        .widgetAccentable()
                    Spacer(minLength: 0)
                    Text("Capture")
                        .font(.system(size: 17, weight: .heavy, design: .rounded))
                        .foregroundStyle(PBJTheme.ink)
                    Text("Tasks, notes, spending, meals…")
                        .font(.system(size: 11, weight: .medium, design: .rounded))
                        .foregroundStyle(PBJTheme.muted)
                        .lineLimit(2)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            }
        }
        .widgetURL(CaptureLink.url)
    }
}

/// The same shortcut as a Control Center, Lock Screen or Action button control (iOS 18+).
@available(iOS 18.0, *)
struct CaptureControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "PBJCaptureControl") {
            ControlWidgetButton(action: OpenURLIntent(CaptureLink.url)) {
                Label("Capture", systemImage: "plus.circle.fill")
            }
        }
        .displayName("PB&J capture")
        .description("Open the PB&J capture box.")
    }
}
