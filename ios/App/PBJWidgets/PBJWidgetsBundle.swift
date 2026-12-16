import SwiftUI
import WidgetKit

/// PB&J's Home Screen and Lock Screen widgets.
/// The plan behind them: https://claude.ai/artifact/SBKzRQCREWhYPSh2nUpXVf
@main
struct PBJWidgetsBundle: WidgetBundle {
    var body: some Widget {
        TodayWidget()
        CaptureWidget()
        RoutineWidget()
        JournalPromptWidget()
        MoodWidget()
        ChallengeWidget()
        MealsWidget()
        BudgetWidget()
        CycleWidget()
        if #available(iOS 18.0, *) {
            CaptureControl()
        }
    }
}
