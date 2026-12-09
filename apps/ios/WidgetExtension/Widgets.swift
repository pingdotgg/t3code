import SwiftUI
import WidgetKit

@main
struct T3Widgets: WidgetBundle {
    var body: some Widget {
        AgentWidget()
        SubscriptionWidget()
        LiveActivity()
    }
}

struct WidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshot?

    var agentURL: URL {
        guard let status = snapshot?.agents else { return WidgetSnapshot.settingsURL }
        return stale ? WidgetSnapshot.agentsURL : status.rows.first?.url ?? WidgetSnapshot.agentsURL
    }

    var stale: Bool {
        guard let snapshot else { return true }
        return date.timeIntervalSince(snapshot.date) >= WidgetSnapshot.lifetime
    }
}

struct WidgetTimeline: TimelineProvider {
    func placeholder(in context: Context) -> WidgetEntry {
        let now = Date()
        var status = AgentActivity.ContentState(active: 2)
        status.rows = [
            .init(id: "preview", title: String(localized: "Review changes"), machine: "MacBook", phase: .working),
            .init(id: "second", title: String(localized: "Run tests"), machine: "Mac Studio", phase: .working)
        ]
        let limit = SubscriptionStatus.Window(provider: "Codex", machine: "Mac", period: String(localized: "Session"),
                                               remaining: 74, reset: now.addingTimeInterval(3600), checked: now)
        let week = SubscriptionStatus.Window(provider: "Codex", machine: "Mac", period: String(localized: "Weekly"),
                                              remaining: 88, reset: now.addingTimeInterval(86400), checked: now)
        let sample = WidgetSnapshot(date: now, agents: status, usage: SubscriptionStatus(windows: [limit, week]))
        return WidgetEntry(date: now, snapshot: sample)
    }

    func getSnapshot(in context: Context, completion: @escaping (WidgetEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : WidgetEntry(date: Date(), snapshot: WidgetSnapshot.load()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WidgetEntry>) -> Void) {
        let now = Date()
        let snapshot = WidgetSnapshot.load()
        var dates: Set<Date> = [now]
        if let snapshot {
            let expiry = snapshot.date.addingTimeInterval(WidgetSnapshot.lifetime)
            if expiry > now { dates.insert(expiry) }
            for window in snapshot.usage?.windows ?? [] {
                let stale = window.checked.addingTimeInterval(WidgetSnapshot.lifetime)
                if stale > now && stale < expiry { dates.insert(stale) }
                if let reset = window.reset, reset > now && reset < expiry { dates.insert(reset) }
            }
        }
        let entries = dates.sorted().map { WidgetEntry(date: $0, snapshot: snapshot) }
        completion(Timeline(entries: entries, policy: .never))
    }
}

struct AgentWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetSnapshot.agentKind, provider: WidgetTimeline()) { entry in
            AgentWidgetView(entry: entry)
                .containerBackground(.black, for: .widget)
                .widgetURL(entry.agentURL)
        }
        .configurationDisplayName("Agent activity")
        .description("See working agents and requests that need attention.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryCircular])
    }
}

struct AgentWidgetView: View {
    let entry: WidgetEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        let status = entry.snapshot?.agents
        if family == .accessoryCircular {
            let fresh = status != nil && !entry.stale
            VStack(spacing: 0) {
                Image(systemName: fresh ? status?.rows.first?.phase.symbol ?? "terminal" : "clock")
                Text(fresh ? (status?.active ?? 0).formatted() : "T3").font(.caption.bold())
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(status?.headline(stale: entry.stale) ?? String(localized: "Agent activity"))
        } else if let status {
            if family == .accessoryRectangular {
                VStack(alignment: .leading) {
                    Text(status.headline(stale: entry.stale)).font(.headline)
                    if !entry.stale, let row = status.rows.first {
                        Text(row.title).font(.caption).lineLimit(1).privacySensitive()
                    }
                }
            } else {
                AgentStatusView(status: status, stale: entry.stale, count: family == .systemLarge ? 5 : family == .systemMedium ? 2 : 1,
                                compact: family == .systemSmall)
                    .environment(\.colorScheme, .dark)
            }
        } else {
            DisabledWidget(title: String(localized: "Agent activity"))
        }
    }
}

struct DisabledWidget: View {
    let title: String
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.headline)
            Text("Tap to enable in T3 settings.").font(.caption).foregroundStyle(.secondary)
        }
        .environment(\.colorScheme, .dark)
    }
}
