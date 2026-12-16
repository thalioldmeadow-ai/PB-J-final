import SwiftUI
import WidgetKit
import AppIntents

/// Mood check-in: five faces. Tap one to log today's mood, another to change
/// it, the same one again to clear it. Check-ins made in the app with notes are
/// never changed from here; tapping logs a new quick check-in instead.
struct MoodWidget: Widget {
    let kind = "PBJMood"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: MoodProvider()) { entry in
            MoodWidgetView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Mood check-in")
        .description("Log how you feel with one tap.")
        .supportedFamilies([.systemMedium, .systemSmall, .accessoryCircular])
    }
}

struct MoodEntry: TimelineEntry {
    let date: Date
    let signedIn: Bool
    let day: String
    let choices: [WidgetMood.Choice]
    let current: WidgetStore.MoodNow
}

struct MoodProvider: TimelineProvider {
    static let fallbackChoices = [
        WidgetMood.Choice(id: "joyful", label: "Joyful"),
        WidgetMood.Choice(id: "calm", label: "Calm"),
        WidgetMood.Choice(id: "tired", label: "Tired"),
        WidgetMood.Choice(id: "low", label: "Low"),
        WidgetMood.Choice(id: "stressed", label: "Stressed"),
    ]

    func placeholder(in context: Context) -> MoodEntry {
        MoodEntry(date: Date(), signedIn: true, day: "", choices: Self.fallbackChoices,
                  current: .init(entryId: "p", moodId: "calm", label: "Calm", fromWidget: true))
    }

    func getSnapshot(in context: Context, completion: @escaping (MoodEntry) -> Void) {
        completion(context.isPreview && WidgetStore.snapshot() == nil ? placeholder(in: context) : entry(at: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<MoodEntry>) -> Void) {
        let midnight = PBJDates.startOfNextDay()
        completion(Timeline(entries: [entry(at: Date()), entry(at: midnight)], policy: .after(midnight)))
    }

    private func entry(at date: Date) -> MoodEntry {
        guard let snapshot = WidgetStore.snapshot() else {
            return MoodEntry(date: date, signedIn: false, day: "", choices: [], current: .init(fromWidget: false))
        }
        let day = PBJDates.localDayKey(date)
        let choices = snapshot.mood?.choices.isEmpty == false ? snapshot.mood!.choices : Self.fallbackChoices
        let current = WidgetStore.moodNow(snapshot: snapshot, pending: WidgetStore.pendingActions(), day: day)
        return MoodEntry(date: date, signedIn: true, day: day, choices: choices, current: current)
    }
}

extension WidgetStore.MoodNow {
    init(fromWidget: Bool) { self.init(entryId: nil, moodId: nil, label: nil, fromWidget: fromWidget) }
}

enum MoodIcon {
    static func name(_ id: String) -> String {
        switch id {
        case "joyful", "happy", "radiant": return "sun.max.fill"
        case "calm", "peaceful": return "leaf.fill"
        case "tired": return "moon.zzz.fill"
        case "low", "sad", "lonely": return "cloud.fill"
        case "stressed", "overwhelmed", "anxious": return "water.waves"
        default: return "circle.fill"
        }
    }
}

struct MoodWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: MoodEntry

    var body: some View {
        Group {
            if !entry.signedIn {
                LockedWidgetView(message: "Open PB&J once to set up widgets")
            } else if family == .accessoryCircular {
                ZStack {
                    AccessoryWidgetBackground()
                    Image(systemName: entry.current.moodId.map(MoodIcon.name) ?? "face.smiling")
                        .font(.system(size: 20, weight: .semibold))
                        .widgetAccentable()
                        .privacySensitive()
                }
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("How are you?")
                            .font(.system(size: 14, weight: .heavy, design: .rounded))
                            .foregroundStyle(PBJTheme.ink)
                        Spacer(minLength: 4)
                        if let label = entry.current.label {
                            Text(label)
                                .font(.system(size: 11, weight: .bold, design: .rounded))
                                .foregroundStyle(PBJTheme.moss)
                                .privacySensitive()
                                .widgetAccentable()
                        }
                    }
                    Spacer(minLength: 0)
                    let shown = family == .systemSmall ? Array(entry.choices.prefix(4)) : entry.choices
                    if family == .systemSmall {
                        LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
                            ForEach(shown) { choice in face(choice) }
                        }
                    } else {
                        HStack(spacing: 6) {
                            ForEach(shown) { choice in face(choice) }
                        }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        }
        .widgetURL(PBJLink.open("/health/mood"))
    }

    private func face(_ choice: WidgetMood.Choice) -> some View {
        let selected = entry.current.moodId == choice.id
        // Only a check-in the widget logged can be changed or cleared here.
        let entryID = entry.current.fromWidget ? (entry.current.entryId ?? UUID().uuidString) : UUID().uuidString
        let clears = selected && entry.current.fromWidget
        return Button(intent: SetMoodIntent(entryID: entryID, moodID: choice.id, day: entry.day, completed: !clears)) {
            VStack(spacing: 3) {
                Image(systemName: MoodIcon.name(choice.id))
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(selected ? PBJTheme.onAccent : PBJTheme.moss)
                    .frame(width: 34, height: 34)
                    .background(Circle().fill(selected ? PBJTheme.moss : PBJTheme.card))
                    .widgetAccentable()
                if family != .systemSmall {
                    Text(choice.label)
                        .font(.system(size: 9, weight: .semibold, design: .rounded))
                        .foregroundStyle(PBJTheme.muted)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(clears ? "Clear \(choice.label)" : "Log \(choice.label)")
    }
}
