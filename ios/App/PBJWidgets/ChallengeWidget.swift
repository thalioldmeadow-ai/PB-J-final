import SwiftUI
import WidgetKit
import AppIntents

/// Challenge progress: "Day 12 of 30", today's task, and a button to mark
/// the day done (or undo it the same day).
struct ChallengeWidget: Widget {
    let kind = "PBJChallenge"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: ChallengeProvider()) { entry in
            ChallengeWidgetView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Challenge")
        .description("Your challenge day and today's task. Mark it done right here.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular])
    }
}

struct ChallengeEntry: TimelineEntry {
    let date: Date
    let signedIn: Bool
    let day: String
    let challenge: WidgetChallenge?
    let doneCount: Int
    /// The day number shown: done today, or next to do.
    let dayNumber: Int
    let doneToday: Bool
    let task: String?
}

struct ChallengeProvider: TimelineProvider {
    func placeholder(in context: Context) -> ChallengeEntry {
        ChallengeEntry(date: Date(), signedIn: true, day: "",
                       challenge: WidgetChallenge(id: "p", title: "30 days of calm", totalDays: 30, completedDays: Array(1...11), days: []),
                       doneCount: 11, dayNumber: 12, doneToday: false, task: "Take a 10 minute walk")
    }

    func getSnapshot(in context: Context, completion: @escaping (ChallengeEntry) -> Void) {
        completion(context.isPreview && WidgetStore.snapshot() == nil ? placeholder(in: context) : entry(at: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<ChallengeEntry>) -> Void) {
        let midnight = PBJDates.startOfNextDay()
        completion(Timeline(entries: [entry(at: Date()), entry(at: midnight)], policy: .after(midnight)))
    }

    private func entry(at date: Date) -> ChallengeEntry {
        let day = PBJDates.localDayKey(date)
        guard let snapshot = WidgetStore.snapshot() else {
            return ChallengeEntry(date: date, signedIn: false, day: day, challenge: nil, doneCount: 0, dayNumber: 1, doneToday: false, task: nil)
        }
        guard let challenge = snapshot.challenge else {
            return ChallengeEntry(date: date, signedIn: true, day: day, challenge: nil, doneCount: 0, dayNumber: 1, doneToday: false, task: nil)
        }
        let now = WidgetStore.challengeNow(challenge, snapshotDay: snapshot.day, pending: WidgetStore.pendingActions(), day: day)
        // Same rule as the Home screen: the next day is the number done plus one.
        let number = now.doneToday ?? (now.done.count + 1)
        let task = challenge.days.first { $0.day == number }?.task
        return ChallengeEntry(date: date, signedIn: true, day: day, challenge: challenge, doneCount: now.done.count,
                              dayNumber: number, doneToday: now.doneToday != nil, task: task)
    }
}

struct ChallengeWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: ChallengeEntry

    var body: some View {
        Group {
            if !entry.signedIn {
                LockedWidgetView(message: "Open PB&J once to set up widgets")
            } else if let challenge = entry.challenge {
                if family == .accessoryCircular {
                    Gauge(value: Double(entry.doneCount), in: 0...Double(max(challenge.totalDays, 1))) {
                        Text("Day")
                    } currentValueLabel: {
                        Text("\(entry.dayNumber)")
                    }
                    .gaugeStyle(.accessoryCircularCapacity)
                    .widgetAccentable()
                } else {
                    content(challenge)
                }
            } else {
                LockedWidgetView(message: "Start a challenge in PB&J")
            }
        }
        .widgetURL(PBJLink.open("/challenges"))
    }

    private func content(_ challenge: WidgetChallenge) -> some View {
        let finished = entry.doneCount >= challenge.totalDays && !entry.doneToday
        return VStack(alignment: .leading, spacing: 6) {
            Text(challenge.title)
                .font(.system(size: 11, weight: .heavy, design: .rounded))
                .textCase(.uppercase)
                .foregroundStyle(PBJTheme.moss)
                .lineLimit(1)
                .widgetAccentable()
            Text(finished ? "All \(challenge.totalDays) days done" : "Day \(entry.dayNumber) of \(challenge.totalDays)")
                .font(.system(size: 17, weight: .heavy, design: .rounded))
                .foregroundStyle(PBJTheme.ink)
            ProgressView(value: Double(entry.doneCount), total: Double(max(challenge.totalDays, 1)))
                .tint(PBJTheme.moss)
            if let task = entry.task, !finished {
                Text(task)
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(PBJTheme.muted)
                    .lineLimit(family == .systemSmall ? 2 : 3)
            }
            Spacer(minLength: 0)
            if !finished {
                Button(intent: SetChallengeDayIntent(challengeID: challenge.id, dayNumber: entry.dayNumber, day: entry.day, completed: !entry.doneToday)) {
                    HStack(spacing: 6) {
                        TickMark(done: entry.doneToday, size: 18)
                        Text(entry.doneToday ? "Done today" : "Mark done")
                            .font(.system(size: 12, weight: .bold, design: .rounded))
                            .foregroundStyle(PBJTheme.ink)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(entry.doneToday ? "Undo day \(entry.dayNumber)" : "Mark day \(entry.dayNumber) done")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}
