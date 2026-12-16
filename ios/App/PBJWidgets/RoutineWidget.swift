import SwiftUI
import WidgetKit
import AppIntents

/// Routine: today's steps of one routine, ticked and unticked from the widget.
/// By default it shows the morning routine before noon and the night routine
/// from 5 pm; long-press › Edit Widget picks a fixed routine instead.
struct RoutineWidget: Widget {
    let kind = "PBJRoutine"

    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: kind, intent: SelectRoutineIntent.self, provider: RoutineProvider()) { entry in
            RoutineWidgetView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Routine")
        .description("Tick off the steps of your morning or night routine.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

struct RoutineEntry: TimelineEntry {
    struct Step: Identifiable, Hashable {
        let id: String
        let title: String
        let done: Bool
    }

    let date: Date
    let signedIn: Bool
    let routine: WidgetRoutine?
    let day: String
    let steps: [Step]
    let streak: Int
}

struct RoutineProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> RoutineEntry {
        RoutineEntry(
            date: Date(), signedIn: true,
            routine: WidgetRoutine(id: "p", name: "Morning", type: "morning", streakEnabled: true, streak: 4, steps: [], completedStepIds: []),
            day: "",
            steps: [
                .init(id: "1", title: "Glass of water", done: true),
                .init(id: "2", title: "Stretch", done: true),
                .init(id: "3", title: "Plan the day", done: false),
            ],
            streak: 4
        )
    }

    func snapshot(for configuration: SelectRoutineIntent, in context: Context) async -> RoutineEntry {
        if context.isPreview && WidgetStore.snapshot() == nil { return placeholder(in: context) }
        return entry(for: configuration, at: Date())
    }

    func timeline(for configuration: SelectRoutineIntent, in context: Context) async -> Timeline<RoutineEntry> {
        let now = Date()
        // The automatic choice changes at noon and 5 pm; ticks reset at the next day.
        let midnight = PBJDates.startOfNextDay(now)
        let nowMinute = PBJDates.minuteOfDay(now)
        var dates = [now]
        for minute in [12 * 60, 17 * 60] where minute > nowMinute {
            dates.append(PBJDates.today(at: minute, from: now))
        }
        dates.append(midnight)
        return Timeline(entries: dates.map { entry(for: configuration, at: $0) }, policy: .after(midnight))
    }

    private func entry(for configuration: SelectRoutineIntent, at date: Date) -> RoutineEntry {
        guard let snapshot = WidgetStore.snapshot() else {
            return RoutineEntry(date: date, signedIn: false, routine: nil, day: "", steps: [], streak: 0)
        }
        let routine = pick(configuration.routine?.id, from: snapshot.routines, at: date)
        let day = PBJDates.routineDayKey(date)
        let pending = WidgetStore.pendingActions()
        let steps = (routine?.steps ?? []).map { step in
            RoutineEntry.Step(
                id: step.id, title: step.title,
                done: routine.map { WidgetStore.isStepCompleted(routine: $0, stepId: step.id, day: day, snapshot: snapshot, pending: pending) } ?? false
            )
        }
        var streak = routine?.streak ?? 0
        // Finishing on the widget counts toward the streak straight away, the
        // same way the app records it when it saves the ticks.
        if let routine, routine.streakEnabled, !steps.isEmpty, steps.allSatisfy(\.done), routine.lastCompletedDate != day {
            streak += 1
        }
        return RoutineEntry(date: date, signedIn: true, routine: routine, day: day, steps: steps, streak: streak)
    }

    private func pick(_ chosenID: String?, from routines: [WidgetRoutine], at date: Date) -> WidgetRoutine? {
        if let chosenID, let chosen = routines.first(where: { $0.id == chosenID }) { return chosen }
        let minute = PBJDates.minuteOfDay(date)
        let wanted = minute < 12 * 60 ? "morning" : minute >= 17 * 60 ? "night" : "custom"
        return routines.first { $0.type == wanted } ?? routines.first
    }
}

struct RoutineWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: RoutineEntry

    var body: some View {
        Group {
            if !entry.signedIn {
                LockedWidgetView(message: "Open PB&J once to set up widgets")
            } else if let routine = entry.routine {
                content(routine)
            } else {
                LockedWidgetView(message: "Add a routine in PB&J")
            }
        }
        .widgetURL(PBJLink.open("/routines", entry.routine.map { ["routine": $0.id] } ?? [:]))
    }

    private func content(_ routine: WidgetRoutine) -> some View {
        let done = entry.steps.filter(\.done).count
        let total = entry.steps.count
        let limit = family == .systemSmall ? 3 : 4
        // Start the list at the first open step so the next thing to do is visible,
        // but keep the step just ticked on screen so the tick can be seen.
        let firstOpen = entry.steps.firstIndex { !$0.done } ?? max(total - limit, 0)
        let start = min(max(firstOpen - 1, 0), max(total - limit, 0))
        let shown = Array(entry.steps.dropFirst(start).prefix(limit))

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(routine.name)
                    .font(.system(size: 14, weight: .heavy, design: .rounded))
                    .foregroundStyle(PBJTheme.ink)
                    .lineLimit(1)
                Spacer(minLength: 2)
                if routine.streakEnabled && entry.streak > 0 {
                    Label("\(entry.streak)", systemImage: "flame.fill")
                        .labelStyle(.titleAndIcon)
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(PBJTheme.rose)
                        .widgetAccentable()
                }
            }
            ProgressView(value: Double(done), total: Double(max(total, 1)))
                .tint(PBJTheme.moss)
            if total > 0 && done == total {
                Spacer(minLength: 0)
                Label("Done for today", systemImage: "checkmark.circle.fill")
                    .font(.system(size: 13, weight: .bold, design: .rounded))
                    .foregroundStyle(PBJTheme.moss)
                    .widgetAccentable()
            }
            ForEach(shown) { step in
                Button(intent: SetRoutineStepIntent(routineID: routine.id, stepID: step.id, day: entry.day, completed: !step.done)) {
                    HStack(spacing: 8) {
                        TickMark(done: step.done, size: 18)
                        Text(step.title)
                            .font(.system(size: 12, weight: .semibold, design: .rounded))
                            .foregroundStyle(step.done ? PBJTheme.muted : PBJTheme.ink)
                            .strikethrough(step.done, color: PBJTheme.muted)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(step.done ? "Mark \(step.title) not done" : "Mark \(step.title) done")
            }
            Spacer(minLength: 0)
            if family != .systemSmall {
                Text("\(done) of \(total) steps")
                    .font(.system(size: 10, weight: .semibold, design: .rounded))
                    .foregroundStyle(PBJTheme.muted)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}
