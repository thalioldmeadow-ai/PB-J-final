import SwiftUI
import WidgetKit
import AppIntents

// Budget and Cycle are opt-in: the app only shares their data after they are
// switched on in Settings › Home Screen widgets. Their figures are marked
// privacy-sensitive, so iOS hides them on the Lock Screen and in StandBy while
// the phone is locked.

struct OptInNeededView: View {
    var name: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: "eye.slash.fill")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(PBJTheme.moss)
                .widgetAccentable()
            Spacer(minLength: 0)
            Text("\(name) is off")
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .foregroundStyle(PBJTheme.ink)
            Text("Turn it on in PB&J Settings › Home Screen widgets")
                .font(.system(size: 10, weight: .medium, design: .rounded))
                .foregroundStyle(PBJTheme.muted)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

// MARK: Budget left

struct BudgetWidget: Widget {
    let kind = "PBJBudget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: BudgetProvider()) { entry in
            BudgetWidgetView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Budget left")
        .description("What's left of this month's budget. Hidden while your phone is locked.")
        .supportedFamilies([.systemSmall])
    }
}

struct BudgetEntry: TimelineEntry {
    let date: Date
    let signedIn: Bool
    let budget: WidgetBudget?
}

struct BudgetProvider: TimelineProvider {
    func placeholder(in context: Context) -> BudgetEntry {
        BudgetEntry(date: Date(), signedIn: true, budget: WidgetBudget(
            month: "December", budget: 1000, spent: 410, left: 590,
            budgetLabel: "$1,000", spentLabel: "$410", leftLabel: "$590"))
    }

    func getSnapshot(in context: Context, completion: @escaping (BudgetEntry) -> Void) {
        completion(context.isPreview && WidgetStore.snapshot() == nil ? placeholder(in: context) : entry())
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<BudgetEntry>) -> Void) {
        completion(Timeline(entries: [entry()], policy: .after(PBJDates.startOfNextDay())))
    }

    private func entry() -> BudgetEntry {
        guard let snapshot = WidgetStore.snapshot() else { return BudgetEntry(date: Date(), signedIn: false, budget: nil) }
        return BudgetEntry(date: Date(), signedIn: true, budget: snapshot.budget)
    }
}

struct BudgetWidgetView: View {
    let entry: BudgetEntry

    var body: some View {
        Group {
            if !entry.signedIn {
                LockedWidgetView(message: "Open PB&J once to set up widgets")
            } else if let budget = entry.budget {
                VStack(alignment: .leading, spacing: 6) {
                    Text(budget.month)
                        .font(.system(size: 11, weight: .heavy, design: .rounded))
                        .textCase(.uppercase)
                        .foregroundStyle(PBJTheme.moss)
                        .widgetAccentable()
                    Spacer(minLength: 0)
                    if budget.budget <= 0 {
                        Text("Set a monthly budget in PB&J")
                            .font(.system(size: 13, weight: .semibold, design: .rounded))
                            .foregroundStyle(PBJTheme.ink)
                    } else {
                        Text(budget.leftLabel)
                            .font(.system(size: 26, weight: .heavy, design: .rounded))
                            .foregroundStyle(budget.left < 0 ? PBJTheme.rose : PBJTheme.ink)
                            .minimumScaleFactor(0.6)
                            .lineLimit(1)
                            .privacySensitive()
                        Text(budget.left < 0 ? "over budget" : "left of \(budget.budgetLabel)")
                            .font(.system(size: 11, weight: .medium, design: .rounded))
                            .foregroundStyle(PBJTheme.muted)
                            .privacySensitive()
                        ProgressView(value: min(budget.spent, budget.budget), total: budget.budget)
                            .tint(budget.left < 0 ? PBJTheme.rose : PBJTheme.moss)
                            .privacySensitive()
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                OptInNeededView(name: "Budget widget")
            }
        }
        .widgetURL(PBJLink.open("/plan", ["tab": "budgeting"]))
    }
}

// MARK: Cycle phase

struct CycleWidget: Widget {
    let kind = "PBJCycle"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: CycleProvider()) { entry in
            CycleWidgetView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Cycle")
        .description("Your cycle day, and a quick period log. Hidden while your phone is locked.")
        .supportedFamilies([.systemSmall, .accessoryCircular])
    }
}

struct CycleEntry: TimelineEntry {
    let date: Date
    let signedIn: Bool
    let day: String
    let cycle: WidgetCycle?
    let periodToday: Bool
}

struct CycleProvider: TimelineProvider {
    func placeholder(in context: Context) -> CycleEntry {
        CycleEntry(date: Date(), signedIn: true, day: "", cycle: WidgetCycle(cycleDay: 14, phase: "Ovulatory", periodToday: false), periodToday: false)
    }

    func getSnapshot(in context: Context, completion: @escaping (CycleEntry) -> Void) {
        completion(context.isPreview && WidgetStore.snapshot() == nil ? placeholder(in: context) : entry(at: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<CycleEntry>) -> Void) {
        let midnight = PBJDates.startOfNextDay()
        completion(Timeline(entries: [entry(at: Date()), entry(at: midnight)], policy: .after(midnight)))
    }

    private func entry(at date: Date) -> CycleEntry {
        let day = PBJDates.localDayKey(date)
        guard let snapshot = WidgetStore.snapshot() else {
            return CycleEntry(date: date, signedIn: false, day: day, cycle: nil, periodToday: false)
        }
        guard var cycle = snapshot.cycle else {
            return CycleEntry(date: date, signedIn: true, day: day, cycle: nil, periodToday: false)
        }
        // The snapshot's cycle day was worked out on the day it was written; move it on.
        if let start = cycle.cycleDay, snapshot.day != day,
           let built = PBJDates.date(fromDayKey: snapshot.day), let today = PBJDates.date(fromDayKey: day) {
            let moved = start + (Calendar.current.dateComponents([.day], from: built, to: today).day ?? 0)
            cycle.cycleDay = moved <= 45 ? moved : nil
            cycle.phase = cycle.cycleDay.map(CycleProvider.phase(for:))
        }
        let periodToday = WidgetStore.periodToday(snapshot: snapshot, pending: WidgetStore.pendingActions(), day: day)
        return CycleEntry(date: date, signedIn: true, day: day, cycle: cycle, periodToday: periodToday)
    }

    /// The same ranges the Cycle screen shows.
    static func phase(for day: Int) -> String {
        day <= 5 ? "Menstrual" : day <= 13 ? "Follicular" : day <= 16 ? "Ovulatory" : "Luteal"
    }
}

struct CycleWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: CycleEntry

    var body: some View {
        Group {
            if !entry.signedIn {
                LockedWidgetView(message: "Open PB&J once to set up widgets")
            } else if let cycle = entry.cycle {
                if family == .accessoryCircular {
                    ZStack {
                        AccessoryWidgetBackground()
                        VStack(spacing: 0) {
                            Text("Day").font(.system(size: 9, weight: .semibold))
                            Text(cycle.cycleDay.map(String.init) ?? "–").font(.system(size: 18, weight: .bold))
                        }
                        .privacySensitive()
                    }
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Cycle")
                            .font(.system(size: 11, weight: .heavy, design: .rounded))
                            .textCase(.uppercase)
                            .foregroundStyle(PBJTheme.rose)
                            .widgetAccentable()
                        Spacer(minLength: 0)
                        if let day = cycle.cycleDay {
                            Text("Day \(day)")
                                .font(.system(size: 24, weight: .heavy, design: .rounded))
                                .foregroundStyle(PBJTheme.ink)
                                .privacySensitive()
                            Text(cycle.phase ?? "")
                                .font(.system(size: 11, weight: .medium, design: .rounded))
                                .foregroundStyle(PBJTheme.muted)
                                .privacySensitive()
                        } else {
                            Text("Log a period to see your day")
                                .font(.system(size: 12, weight: .semibold, design: .rounded))
                                .foregroundStyle(PBJTheme.ink)
                        }
                        Button(intent: SetPeriodTodayIntent(day: entry.day, completed: !entry.periodToday)) {
                            HStack(spacing: 6) {
                                TickMark(done: entry.periodToday, size: 18)
                                Text("Period today")
                                    .font(.system(size: 12, weight: .bold, design: .rounded))
                                    .foregroundStyle(PBJTheme.ink)
                            }
                        }
                        .buttonStyle(.plain)
                        .privacySensitive()
                        .accessibilityLabel(entry.periodToday ? "Remove today's period log" : "Log a period today")
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                }
            } else {
                OptInNeededView(name: "Cycle widget")
            }
        }
        .widgetURL(PBJLink.open("/health/cycle"))
    }
}
