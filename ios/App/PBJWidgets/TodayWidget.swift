import SwiftUI
import WidgetKit
import AppIntents

/// Today: the day's tasks and time blocks, ticked and unticked from the widget.
struct TodayWidget: Widget {
    let kind = "PBJToday"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TodayProvider()) { entry in
            TodayWidgetView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Today")
        .description("Your next tasks and time blocks. Tick them off right here.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryInline])
    }
}

struct TodayEntry: TimelineEntry {
    let date: Date
    let signedIn: Bool
    /// Today's items with the widget's own ticks applied.
    let items: [TodayItem]
}

struct TodayItem: Identifiable, Hashable {
    let task: WidgetTask
    let done: Bool
    var id: String { task.id }
}

struct TodayProvider: TimelineProvider {
    func placeholder(in context: Context) -> TodayEntry {
        TodayEntry(date: Date(), signedIn: true, items: [
            TodayItem(task: WidgetTask(id: "a", title: "Morning walk", day: "", kind: "timeblock", startMinute: 480, timeLabel: "08:00 AM", completed: true), done: true),
            TodayItem(task: WidgetTask(id: "b", title: "Dentist", day: "", kind: "timeblock", startMinute: 900, timeLabel: "03:00 PM", completed: false), done: false),
            TodayItem(task: WidgetTask(id: "c", title: "Call Mum", day: "", kind: "todo", completed: false), done: false),
        ])
    }

    func getSnapshot(in context: Context, completion: @escaping (TodayEntry) -> Void) {
        completion(context.isPreview && WidgetStore.snapshot() == nil ? placeholder(in: context) : entry(at: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TodayEntry>) -> Void) {
        let now = Date()
        // Redraw when each timed item starts, so "next up" moves along, and at midnight.
        var dates = [now]
        if let snapshot = WidgetStore.snapshot() {
            let today = PBJDates.localDayKey(now)
            let nowMinute = PBJDates.minuteOfDay(now)
            for task in snapshot.tasks where task.day == today {
                if let start = task.startMinute, start > nowMinute {
                    dates.append(PBJDates.today(at: start, from: now))
                }
            }
        }
        let midnight = PBJDates.startOfNextDay(now)
        dates.append(midnight)
        let entries = Array(Set(dates)).sorted().prefix(40).map { entry(at: $0) }
        completion(Timeline(entries: entries, policy: .after(midnight)))
    }

    func entry(at date: Date) -> TodayEntry {
        guard let snapshot = WidgetStore.snapshot() else {
            return TodayEntry(date: date, signedIn: false, items: [])
        }
        let pending = WidgetStore.pendingActions()
        let today = PBJDates.localDayKey(date)
        let nowMinute = PBJDates.minuteOfDay(date)
        let items = snapshot.tasks
            .filter { $0.day == today }
            .map { TodayItem(task: $0, done: WidgetStore.isTaskCompleted($0, pending: pending)) }
            // A finished time block that is already over drops off; everything else
            // stays in place so a tick shows as a tick instead of vanishing.
            .filter { item in
                guard item.done, let start = item.task.startMinute else { return true }
                return start + max(item.task.durationMinutes ?? 30, 15) > nowMinute
            }
        return TodayEntry(date: date, signedIn: true, items: items)
    }
}

struct TodayWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: TodayEntry

    private var openPlan: URL { PBJLink.open("/") }

    var body: some View {
        Group {
            if !entry.signedIn {
                switch family {
                case .accessoryInline: Text("Open PB&J to set up")
                case .accessoryRectangular: Text("Open PB&J to see today").font(.caption)
                default: LockedWidgetView(message: "Open PB&J once to set up widgets")
                }
            } else {
                switch family {
                case .accessoryInline: inline
                case .accessoryRectangular: rectangular
                case .systemSmall: list(limit: 3, compact: true)
                case .systemLarge: list(limit: 8, compact: false)
                default: list(limit: 4, compact: false)
                }
            }
        }
        .widgetURL(openPlan)
    }

    private var nextOpen: TodayItem? { entry.items.first { !$0.done } }

    @ViewBuilder
    private var inline: some View {
        if let next = nextOpen {
            Text("\(next.task.timeLabel.map { "\($0) " } ?? "")\(next.task.title)").privacySensitive()
        } else {
            Text(entry.items.isEmpty ? "Nothing planned today" : "All done today")
        }
    }

    private var rectangular: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Today · \(entry.items.filter(\.done).count)/\(entry.items.count)")
                .font(.caption2.weight(.semibold))
                .widgetAccentable()
            if let next = nextOpen {
                Text(next.task.title).font(.headline).lineLimit(1).privacySensitive()
                if let time = next.task.timeLabel { Text(time).font(.caption) }
            } else {
                Text(entry.items.isEmpty ? "Nothing planned" : "All done").font(.headline)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func list(limit: Int, compact: Bool) -> some View {
        let shown = Array(entry.items.prefix(limit))
        let doneCount = entry.items.filter(\.done).count
        return VStack(alignment: .leading, spacing: compact ? 6 : 8) {
            HStack(alignment: .firstTextBaseline) {
                Text("Today")
                    .font(.system(size: compact ? 13 : 15, weight: .heavy, design: .rounded))
                    .foregroundStyle(PBJTheme.ink)
                Spacer()
                if !entry.items.isEmpty {
                    Text("\(doneCount)/\(entry.items.count)")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(PBJTheme.moss)
                        .widgetAccentable()
                }
            }
            if shown.isEmpty {
                Spacer(minLength: 0)
                Text("Nothing planned")
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(PBJTheme.muted)
                Spacer(minLength: 0)
            } else {
                ForEach(shown) { item in
                    TaskRow(item: item, compact: compact)
                }
                if entry.items.count > shown.count {
                    Text("+\(entry.items.count - shown.count) more")
                        .font(.system(size: 10, weight: .semibold, design: .rounded))
                        .foregroundStyle(PBJTheme.muted)
                }
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

private struct TaskRow: View {
    let item: TodayItem
    let compact: Bool

    var body: some View {
        // The tick is a button that flips the task; the rest of the row opens the app.
        HStack(spacing: 8) {
            Button(intent: SetTaskCompletedIntent(taskID: item.task.id, completed: !item.done)) {
                TickMark(done: item.done, size: compact ? 18 : 20)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(item.done ? "Mark \(item.task.title) not done" : "Mark \(item.task.title) done")

            if let color = PBJTheme.color(hex: item.task.color), !compact {
                RoundedRectangle(cornerRadius: 1.5).fill(color).frame(width: 3, height: 16)
            }
            VStack(alignment: .leading, spacing: 0) {
                Text(item.task.title)
                    .font(.system(size: compact ? 12 : 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(item.done ? PBJTheme.muted : PBJTheme.ink)
                    .strikethrough(item.done, color: PBJTheme.muted)
                    .lineLimit(1)
                    .privacySensitive()
                if let time = item.task.timeLabel, !compact {
                    Text(time)
                        .font(.system(size: 10, weight: .medium, design: .rounded))
                        .foregroundStyle(PBJTheme.muted)
                }
            }
            Spacer(minLength: 0)
            if let time = item.task.timeLabel, compact {
                Text(shortTime(time))
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundStyle(PBJTheme.muted)
            }
        }
    }

    /// "09:00 AM" → "9am", to fit a small widget.
    private func shortTime(_ label: String) -> String {
        let parts = label.split(separator: " ")
        guard parts.count == 2 else { return label }
        let hm = parts[0].split(separator: ":")
        guard hm.count == 2, let hour = Int(hm[0]) else { return label }
        let suffix = parts[1].lowercased()
        return hm[1] == "00" ? "\(hour)\(suffix)" : "\(hour):\(hm[1])\(suffix)"
    }
}
