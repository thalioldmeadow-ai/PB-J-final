import SwiftUI
import WidgetKit
import AppIntents

/// Journal prompt: one of the app's built-in prompts, never an entry.
/// The arrow shows the next prompt; tapping opens the journal on that prompt.
struct JournalPromptWidget: Widget {
    let kind = "PBJJournalPrompt"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: PromptProvider()) { entry in
            JournalPromptView(entry: entry).pbjBackground()
        }
        .configurationDisplayName("Journal prompt")
        .description("A gentle prompt to write about. Your entries never show here.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

struct PromptEntry: TimelineEntry {
    let date: Date
    let prompt: WidgetPrompt
}

struct PromptProvider: TimelineProvider {
    /// Used before the app has shared its prompt list.
    static let fallback = [
        WidgetPrompt(id: "p1", text: "What made you smile today?", category: "Gratitude"),
        WidgetPrompt(id: "p2", text: "What is one thing you are proud of yourself for?", category: "Self-Reflection"),
        WidgetPrompt(id: "p5", text: "What is something you are looking forward to?", category: "Hope"),
    ]

    func placeholder(in context: Context) -> PromptEntry {
        PromptEntry(date: Date(), prompt: Self.fallback[0])
    }

    func getSnapshot(in context: Context, completion: @escaping (PromptEntry) -> Void) {
        completion(entry(at: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<PromptEntry>) -> Void) {
        let midnight = PBJDates.startOfNextDay()
        completion(Timeline(entries: [entry(at: Date())], policy: .after(midnight)))
    }

    /// A new prompt each day, moved along by the widget's arrow.
    private func entry(at date: Date) -> PromptEntry {
        let prompts = WidgetStore.snapshot()?.prompts.nilIfEmpty ?? Self.fallback
        let dayNumber = Calendar.current.ordinality(of: .day, in: .era, for: date) ?? 0
        let offset = WidgetStore.defaults?.integer(forKey: WidgetStore.promptOffsetKey) ?? 0
        let index = ((dayNumber + offset) % prompts.count + prompts.count) % prompts.count
        return PromptEntry(date: date, prompt: prompts[index])
    }
}

private extension Array {
    var nilIfEmpty: [Element]? { isEmpty ? nil : self }
}

struct JournalPromptView: View {
    @Environment(\.widgetFamily) private var family
    let entry: PromptEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label(entry.prompt.category, systemImage: entry.prompt.category == "Gratitude" ? "heart.fill" : "book.closed.fill")
                    .font(.system(size: 10, weight: .heavy, design: .rounded))
                    .textCase(.uppercase)
                    .foregroundStyle(entry.prompt.category == "Gratitude" ? PBJTheme.rose : PBJTheme.moss)
                    .widgetAccentable()
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button(intent: NextPromptIntent()) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(PBJTheme.ink)
                        .frame(width: 24, height: 24)
                        .background(Circle().fill(PBJTheme.card))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Next prompt")
            }
            Text(entry.prompt.text)
                .font(.system(size: family == .systemSmall ? 14 : 16, weight: .bold, design: .serif))
                .foregroundStyle(PBJTheme.ink)
                .minimumScaleFactor(0.8)
                .lineLimit(family == .systemSmall ? 4 : 3)
            Spacer(minLength: 0)
            if family != .systemSmall {
                Label("Write", systemImage: "pencil")
                    .font(.system(size: 12, weight: .bold, design: .rounded))
                    .foregroundStyle(PBJTheme.onAccent)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Capsule().fill(PBJTheme.moss))
                    .widgetAccentable()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(PBJLink.open("/journal", ["prompt": entry.prompt.id]))
    }
}
