import SwiftUI
import WidgetKit

/// Meals today: what's planned for breakfast, lunch, dinner and snacks.
/// Tapping a meal opens it; the medium size also has a shopping list button.
struct MealsWidget: Widget {
    let kind = "PBJMeals"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: MealsProvider()) { entry in
            MealsWidgetView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Meals today")
        .description("Today's planned meals.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

struct MealsEntry: TimelineEntry {
    let date: Date
    let signedIn: Bool
    let meals: [WidgetMeal]
}

struct MealsProvider: TimelineProvider {
    func placeholder(in context: Context) -> MealsEntry {
        MealsEntry(date: Date(), signedIn: true, meals: [
            WidgetMeal(id: "a", name: "Overnight oats", type: "breakfast", day: ""),
            WidgetMeal(id: "b", name: "Rainbow stir fry", type: "dinner", day: ""),
        ])
    }

    func getSnapshot(in context: Context, completion: @escaping (MealsEntry) -> Void) {
        completion(context.isPreview && WidgetStore.snapshot() == nil ? placeholder(in: context) : entry(at: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<MealsEntry>) -> Void) {
        let midnight = PBJDates.startOfNextDay()
        completion(Timeline(entries: [entry(at: Date()), entry(at: midnight)], policy: .after(midnight)))
    }

    private func entry(at date: Date) -> MealsEntry {
        guard let snapshot = WidgetStore.snapshot() else { return MealsEntry(date: date, signedIn: false, meals: []) }
        let day = PBJDates.localDayKey(date)
        return MealsEntry(date: date, signedIn: true, meals: (snapshot.meals ?? []).filter { $0.day == day })
    }
}

struct MealsWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: MealsEntry

    var body: some View {
        Group {
            if !entry.signedIn {
                LockedWidgetView(message: "Open PB&J once to set up widgets")
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("Meals today")
                            .font(.system(size: 14, weight: .heavy, design: .rounded))
                            .foregroundStyle(PBJTheme.ink)
                        Spacer(minLength: 4)
                        if family == .systemMedium {
                            Link(destination: PBJLink.open("/shopping-list")) {
                                Label("List", systemImage: "cart.fill")
                                    .font(.system(size: 11, weight: .bold, design: .rounded))
                                    .foregroundStyle(PBJTheme.moss)
                                    .widgetAccentable()
                            }
                        }
                    }
                    if entry.meals.isEmpty {
                        Spacer(minLength: 0)
                        Text("Nothing planned")
                            .font(.system(size: 13, weight: .semibold, design: .rounded))
                            .foregroundStyle(PBJTheme.muted)
                    } else {
                        ForEach(entry.meals.prefix(family == .systemSmall ? 3 : 4)) { meal in
                            Link(destination: PBJLink.open("/meal/\(meal.id)")) {
                                HStack(spacing: 6) {
                                    Text(meal.type.prefix(1).uppercased() + meal.type.dropFirst())
                                        .font(.system(size: 10, weight: .bold, design: .rounded))
                                        .foregroundStyle(PBJTheme.moss)
                                        .frame(width: family == .systemSmall ? 0 : 62, alignment: .leading)
                                        .opacity(family == .systemSmall ? 0 : 1)
                                    Text(meal.name)
                                        .font(.system(size: 12, weight: .semibold, design: .rounded))
                                        .foregroundStyle(PBJTheme.ink)
                                        .lineLimit(1)
                                    Spacer(minLength: 0)
                                }
                            }
                        }
                    }
                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
        }
        .widgetURL(PBJLink.open("/plan", ["tab": "meals"]))
    }
}
