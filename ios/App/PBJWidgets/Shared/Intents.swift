import AppIntents
import WidgetKit

// Buttons on the widgets. Each one queues the change for the app (which saves
// it into the encrypted vault next time it is open) and returns; WidgetKit then
// redraws the widget, which already shows the queued change.

struct SetTaskCompletedIntent: AppIntent {
    static var title: LocalizedStringResource = "Tick a task"
    static var description = IntentDescription("Marks a PB&J task done or not done.")
    static var isDiscoverable = false

    @Parameter(title: "Task") var taskID: String
    @Parameter(title: "Done") var completed: Bool

    init() {}

    init(taskID: String, completed: Bool) {
        self.taskID = taskID
        self.completed = completed
    }

    func perform() async throws -> some IntentResult {
        if let action = WidgetStore.newAction(kind: "task.setCompleted", completed: completed, taskId: taskID) {
            WidgetStore.append(action)
        }
        return .result()
    }
}

struct SetRoutineStepIntent: AppIntent {
    static var title: LocalizedStringResource = "Tick a routine step"
    static var description = IntentDescription("Marks a step of a PB&J routine done or not done today.")
    static var isDiscoverable = false

    @Parameter(title: "Routine") var routineID: String
    @Parameter(title: "Step") var stepID: String
    @Parameter(title: "Day") var day: String
    @Parameter(title: "Done") var completed: Bool

    init() {}

    init(routineID: String, stepID: String, day: String, completed: Bool) {
        self.routineID = routineID
        self.stepID = stepID
        self.day = day
        self.completed = completed
    }

    func perform() async throws -> some IntentResult {
        if let action = WidgetStore.newAction(
            kind: "routine.setStep", completed: completed, routineId: routineID, day: day, stepId: stepID
        ) {
            WidgetStore.append(action)
        }
        return .result()
    }
}

struct SetMoodIntent: AppIntent {
    static var title: LocalizedStringResource = "Log a mood"
    static var description = IntentDescription("Logs, changes or clears today's quick mood check-in in PB&J.")
    static var isDiscoverable = false

    @Parameter(title: "Check-in") var entryID: String
    @Parameter(title: "Mood") var moodID: String
    @Parameter(title: "Day") var day: String
    @Parameter(title: "Logged") var completed: Bool

    init() {}

    init(entryID: String, moodID: String, day: String, completed: Bool) {
        self.entryID = entryID
        self.moodID = moodID
        self.day = day
        self.completed = completed
    }

    func perform() async throws -> some IntentResult {
        if let action = WidgetStore.newAction(kind: "mood.set", completed: completed, day: day, entryId: entryID, moodId: moodID) {
            WidgetStore.append(action)
        }
        return .result()
    }
}

struct SetChallengeDayIntent: AppIntent {
    static var title: LocalizedStringResource = "Mark a challenge day"
    static var description = IntentDescription("Marks a day of your PB&J challenge done or not done.")
    static var isDiscoverable = false

    @Parameter(title: "Challenge") var challengeID: String
    @Parameter(title: "Day number") var dayNumber: Int
    @Parameter(title: "Day") var day: String
    @Parameter(title: "Done") var completed: Bool

    init() {}

    init(challengeID: String, dayNumber: Int, day: String, completed: Bool) {
        self.challengeID = challengeID
        self.dayNumber = dayNumber
        self.day = day
        self.completed = completed
    }

    func perform() async throws -> some IntentResult {
        if let action = WidgetStore.newAction(
            kind: "challenge.setDay", completed: completed, day: day, challengeId: challengeID, dayNumber: dayNumber
        ) {
            WidgetStore.append(action)
        }
        return .result()
    }
}

struct SetPeriodTodayIntent: AppIntent {
    static var title: LocalizedStringResource = "Log a period day"
    static var isDiscoverable = false

    @Parameter(title: "Day") var day: String
    @Parameter(title: "Period") var completed: Bool

    init() {}

    init(day: String, completed: Bool) {
        self.day = day
        self.completed = completed
    }

    func perform() async throws -> some IntentResult {
        if let action = WidgetStore.newAction(kind: "cycle.setPeriod", completed: completed, day: day) {
            WidgetStore.append(action)
        }
        return .result()
    }
}

/// The journal widget's "next prompt" arrow, like the arrow in the app.
/// It only changes which built-in prompt the widget shows, so nothing is queued.
struct NextPromptIntent: AppIntent {
    static var title: LocalizedStringResource = "Next journal prompt"
    static var isDiscoverable = false

    init() {}

    func perform() async throws -> some IntentResult {
        let defaults = WidgetStore.defaults
        let offset = defaults?.integer(forKey: WidgetStore.promptOffsetKey) ?? 0
        defaults?.set(offset + 1, forKey: WidgetStore.promptOffsetKey)
        return .result()
    }
}

// MARK: Choosing a routine for the routine widget

struct RoutineEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Routine"
    static var defaultQuery = RoutineQuery()

    var id: String
    var name: String

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct RoutineQuery: EntityQuery {
    func entities(for identifiers: [String]) async throws -> [RoutineEntity] {
        all().filter { identifiers.contains($0.id) }
    }

    func suggestedEntities() async throws -> [RoutineEntity] { all() }

    private func all() -> [RoutineEntity] {
        (WidgetStore.snapshot()?.routines ?? []).map { RoutineEntity(id: $0.id, name: $0.name) }
    }
}

struct SelectRoutineIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Routine"
    static var description = IntentDescription("Pick a routine, or leave it empty to show your morning routine before noon and your night routine from 5 pm.")

    @Parameter(title: "Routine") var routine: RoutineEntity?

    init() {}
}
