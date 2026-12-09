import SwiftUI
import WidgetKit

struct SubscriptionWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetSnapshot.usageKind, provider: WidgetTimeline()) { entry in
            SubscriptionView(entry: entry)
                .containerBackground(.black, for: .widget)
                .widgetURL(entry.snapshot?.usage == nil ? WidgetSnapshot.settingsURL : WidgetSnapshot.limitsURL)
        }
        .configurationDisplayName("Subscription usage")
        .description("Check remaining usage and upcoming resets.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
    }
}

struct SubscriptionView: View {
    let entry: WidgetEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        let compact = family == .systemSmall || family == .accessoryRectangular
        if let usage = entry.snapshot?.usage {
            let windows = usage.windows.filter { $0.isCurrent(at: entry.date) }
            VStack(alignment: .leading, spacing: compact ? 4 : 10) {
                if family != .accessoryRectangular {
                    HStack {
                        Text("Limits").font(.subheadline.bold())
                        Spacer()
                        if usage.offline > 0 {
                            Label(usage.offline.formatted(), systemImage: "wifi.slash").font(.caption)
                        }
                    }
                }
                if entry.stale || (windows.isEmpty && !usage.windows.isEmpty) {
                    Text("Open T3 to refresh").font(.caption)
                } else if windows.isEmpty {
                    Text(usage.offline > 0 ? String(localized: "Offline") : String(localized: "No usage limits reported."))
                        .font(.caption)
                } else {
                    ForEach(Array(windows.prefix(compact ? 1 : family == .systemMedium ? 2 : 5).enumerated()), id: \.offset) { _, window in
                        meter(window, compact: compact).privacySensitive()
                    }
                }
            }
            .environment(\.colorScheme, .dark)
        } else {
            DisabledWidget(title: String(localized: "Subscription usage"))
        }
    }

    private func meter(_ window: SubscriptionStatus.Window, compact: Bool) -> some View {
        let remaining = (Double(window.remaining) / 100).formatted(.percent)
        return VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(window.provider + " · " + window.period).font(.caption).lineLimit(1)
                if !compact {
                    Spacer(minLength: 0)
                    Text(String(localized: "\(remaining) left")).font(.caption.bold()).fixedSize()
                }
            }
            if compact { Text(String(localized: "\(remaining) left")).font(.headline) }
            if family != .accessoryRectangular {
                ProgressView(value: Double(window.remaining), total: 100)
                    .tint(window.remaining < 20 ? .orange : .blue)
                    .accessibilityHidden(true)
                HStack(spacing: 6) {
                    Text(window.machine)
                    if let reset = window.reset {
                        Spacer(minLength: 0)
                        let sameDay = Calendar.current.isDate(reset, inSameDayAs: entry.date)
                        let time = reset.formatted(date: sameDay ? .omitted : .abbreviated, time: .shortened)
                        Text(String(localized: "Resets \(time)")).layoutPriority(1)
                    }
                }
                .lineLimit(1).foregroundStyle(.secondary).font(.caption2)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
