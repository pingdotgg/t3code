import ActivityKit
import SwiftUI
import WidgetKit

struct LiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AgentActivity.self) { context in
            AgentStatusView(status: context.state, stale: context.isStale, count: 2)
                .padding()
                .preferredColorScheme(.dark)
                .activityBackgroundTint(.black)
                .widgetURL(context.isStale ? WidgetSnapshot.agentsURL : context.state.rows.first?.url)
        } dynamicIsland: { context in
            let status = context.state
            let symbol = context.isStale ? "clock" : status.rows.first?.phase.symbol ?? "terminal"
            let tint: Color = context.isStale ? .secondary : status.rows.first?.phase.color ?? .primary
            return DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    AgentStatusView(status: status, stale: context.isStale, count: 2)
                }
            } compactLeading: {
                Image(systemName: symbol).foregroundStyle(tint)
                    .accessibilityLabel(status.headline(stale: context.isStale))
            } compactTrailing: {
                if context.isStale { Text("T3") }
                else { Text(status.active.formatted()).monospacedDigit().accessibilityHidden(true) }
            } minimal: {
                Image(systemName: symbol).foregroundStyle(tint)
                    .accessibilityLabel(status.headline(stale: context.isStale))
            }
            .widgetURL(context.isStale ? WidgetSnapshot.agentsURL : status.rows.first?.url)
        }
    }
}
