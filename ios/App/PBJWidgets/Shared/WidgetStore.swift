import Foundation
import WidgetKit

// The shape the web app writes: src/widgets/data.ts (WidgetSnapshot).
// Every field the app may leave out is optional, so an older snapshot still decodes.

struct WidgetSnapshot: Codable {
    var version: Int
    var account: String
    var generatedAt: String
    /// Local day the snapshot was built on, yyyy-MM-dd.
    var day: String
    /// UTC day routine ticks belong to, yyyy-MM-dd.
    var progressDay: String
    var tasks: [WidgetTask]
    var routines: [WidgetRoutine]
    var prompts: [WidgetPrompt]
    var mood: WidgetMood?
    var challenge: WidgetChallenge?
    var meals: [WidgetMeal]?
    var budget: WidgetBudget?
    var cycle: WidgetCycle?
    var optIn: OptIn?

    struct OptIn: Codable { var budget: Bool; var cycle: Bool }
}

struct WidgetMood: Codable {
    struct Choice: Codable, Identifiable, Hashable { var id: String; var label: String }
    struct Today: Codable { var entryId: String; var moodId: String; var label: String; var at: String; var fromWidget: Bool }
    var choices: [Choice]
    var today: Today?
}

struct WidgetChallenge: Codable {
    struct Day: Codable, Hashable { var day: Int; var task: String }
    var id: String
    var title: String
    var totalDays: Int
    var completedDays: [Int]
    var doneToday: Int?
    var days: [Day]
}

struct WidgetMeal: Codable, Identifiable, Hashable {
    var id: String
    var name: String
    var type: String
    var day: String
}

struct WidgetBudget: Codable {
    var month: String
    var budget: Double
    var spent: Double
    var left: Double
    var budgetLabel: String
    var spentLabel: String
    var leftLabel: String
}

struct WidgetCycle: Codable {
    var cycleDay: Int?
    var phase: String?
    var periodToday: Bool
}

struct WidgetTask: Codable, Identifiable, Hashable {
    var id: String
    var title: String
    var day: String
    var kind: String
    var startMinute: Int?
    var timeLabel: String?
    var durationMinutes: Int?
    var completed: Bool
    var color: String?
}

struct WidgetRoutine: Codable, Identifiable, Hashable {
    struct Step: Codable, Identifiable, Hashable {
        var id: String
        var title: String
    }

    var id: String
    var name: String
    var type: String
    var streakEnabled: Bool
    var streak: Int
    var lastCompletedDate: String?
    var steps: [Step]
    var completedStepIds: [String]
}

struct WidgetPrompt: Codable, Identifiable, Hashable {
    var id: String
    var text: String
    var category: String
}

/// A widget tap waiting to be saved by the app. Mirrors WidgetAction in
/// src/widgets/data.ts; each one sets an absolute value, so the newest wins.
struct PendingAction: Codable {
    var id: String
    var account: String
    var at: String
    var kind: String
    var taskId: String?
    var routineId: String?
    var day: String?
    var stepId: String?
    var entryId: String?
    var moodId: String?
    var challengeId: String?
    var dayNumber: Int?
    var completed: Bool
}

enum WidgetStore {
    static let snapshotKey = "widget.snapshot"
    static let pendingKey = "widget.pendingActions"
    static let promptOffsetKey = "widget.promptOffset"
    static let themeKey = "widget.theme"

    static var defaults: UserDefaults? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "PBJAppGroup") as? String,
              !group.isEmpty else { return nil }
        return UserDefaults(suiteName: group)
    }

    static func snapshot() -> WidgetSnapshot? {
        guard let json = defaults?.string(forKey: snapshotKey),
              let data = json.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(WidgetSnapshot.self, from: data)
    }

    static func pendingActions() -> [PendingAction] {
        guard let json = defaults?.string(forKey: pendingKey),
              let data = json.data(using: .utf8),
              let actions = try? JSONDecoder().decode([PendingAction].self, from: data) else { return [] }
        return actions
    }

    static func append(_ action: PendingAction) {
        guard let defaults = defaults else { return }
        var actions = pendingActions()
        actions.append(action)
        // A long-unopened app should not grow this forever: keep the newest 500.
        if actions.count > 500 { actions.removeFirst(actions.count - 500) }
        if let data = try? JSONEncoder().encode(actions), let json = String(data: data, encoding: .utf8) {
            defaults.set(json, forKey: pendingKey)
        }
    }

    // MARK: What a widget shows: the snapshot plus taps not yet saved by the app

    static func isTaskCompleted(_ task: WidgetTask, pending: [PendingAction]) -> Bool {
        let latest = pending.last { $0.kind == "task.setCompleted" && $0.taskId == task.id }
        return latest?.completed ?? task.completed
    }

    static func isStepCompleted(
        routine: WidgetRoutine, stepId: String, day: String,
        snapshot: WidgetSnapshot, pending: [PendingAction]
    ) -> Bool {
        let latest = pending.last {
            $0.kind == "routine.setStep" && $0.routineId == routine.id && $0.stepId == stepId && $0.day == day
        }
        if let latest { return latest.completed }
        return snapshot.progressDay == day && routine.completedStepIds.contains(stepId)
    }

    static func newAction(
        kind: String, completed: Bool,
        taskId: String? = nil, routineId: String? = nil, day: String? = nil, stepId: String? = nil,
        entryId: String? = nil, moodId: String? = nil, challengeId: String? = nil, dayNumber: Int? = nil
    ) -> PendingAction? {
        guard let account = snapshot()?.account else { return nil }
        return PendingAction(
            id: UUID().uuidString, account: account, at: isoNow(), kind: kind,
            taskId: taskId, routineId: routineId, day: day, stepId: stepId,
            entryId: entryId, moodId: moodId, challengeId: challengeId, dayNumber: dayNumber,
            completed: completed
        )
    }

    /// Today's mood as the Mood widget shows it: the snapshot's latest check-in,
    /// replaced by the newest unsaved tap from the widget.
    struct MoodNow { var entryId: String?; var moodId: String?; var label: String?; var fromWidget: Bool }

    static func moodNow(snapshot: WidgetSnapshot, pending: [PendingAction], day: String) -> MoodNow {
        let today = snapshot.day == day ? snapshot.mood?.today : nil
        if let tap = pending.last(where: { $0.kind == "mood.set" && $0.day == day }) {
            if !tap.completed { return MoodNow(entryId: nil, moodId: nil, label: nil, fromWidget: true) }
            let label = snapshot.mood?.choices.first { $0.id == tap.moodId }?.label ?? tap.moodId
            return MoodNow(entryId: tap.entryId, moodId: tap.moodId, label: label, fromWidget: true)
        }
        return MoodNow(entryId: today?.entryId, moodId: today?.moodId, label: today?.label, fromWidget: today?.fromWidget ?? false)
    }

    /// Challenge days done, with unsaved widget taps applied, and the day done today if any.
    static func challengeNow(_ challenge: WidgetChallenge, snapshotDay: String, pending: [PendingAction], day: String) -> (done: Set<Int>, doneToday: Int?) {
        var done = Set(challenge.completedDays)
        var doneToday = snapshotDay == day ? challenge.doneToday : nil
        for tap in pending where tap.kind == "challenge.setDay" && tap.challengeId == challenge.id {
            guard let number = tap.dayNumber else { continue }
            if tap.completed {
                done.insert(number)
                if tap.day == day { doneToday = number }
            } else {
                done.remove(number)
                if doneToday == number { doneToday = nil }
            }
        }
        return (done, doneToday)
    }

    static func periodToday(snapshot: WidgetSnapshot, pending: [PendingAction], day: String) -> Bool {
        if let tap = pending.last(where: { $0.kind == "cycle.setPeriod" && $0.day == day }) { return tap.completed }
        return snapshot.day == day && (snapshot.cycle?.periodToday ?? false)
    }
}

// MARK: Days and links

enum PBJDates {
    /// yyyy-MM-dd in the phone's time zone, like the app's task days.
    static func localDayKey(_ date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    /// yyyy-MM-dd in UTC, like the app's routine streak days.
    static func routineDayKey(_ date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    /// Midday on a yyyy-MM-dd day in the phone's time zone.
    static func date(fromDayKey key: String) -> Date? {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return formatter.date(from: "\(key) 12:00")
    }

    static func minuteOfDay(_ date: Date = Date()) -> Int {
        let parts = Calendar.current.dateComponents([.hour, .minute], from: date)
        return (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
    }

    static func startOfNextDay(_ date: Date = Date()) -> Date {
        Calendar.current.date(byAdding: .day, value: 1, to: Calendar.current.startOfDay(for: date)) ?? date
    }

    static func today(at minute: Int, from date: Date = Date()) -> Date {
        Calendar.current.date(byAdding: .minute, value: minute, to: Calendar.current.startOfDay(for: date)) ?? date
    }
}

func isoNow() -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: Date())
}

/// Links the app opens; the allowed screens are listed in src/widgets/links.ts.
enum PBJLink {
    static func open(_ path: String, _ query: [String: String] = [:]) -> URL {
        var components = URLComponents()
        components.scheme = "pbj"
        components.host = "open"
        components.queryItems = [URLQueryItem(name: "path", value: path)]
            + query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        return components.url ?? URL(string: "pbj://open?path=/")!
    }
}
