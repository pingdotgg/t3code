import SwiftUI
import WidgetKit

private let agentActivityStaleAfterSeconds: TimeInterval = 10 * 60

private func parseIsoDate(_ value: String) -> Date? {
  let fractional = ISO8601DateFormatter()
  fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
}

struct AgentActivityEntry: TimelineEntry {
  let date: Date
  let payload: AgentActivityPayload?
}

struct AgentActivityTimelineProvider: TimelineProvider {
  func placeholder(in context: Context) -> AgentActivityEntry {
    AgentActivityEntry(
      date: Date(),
      payload: AgentActivityPayload(
        title: "T3 Code",
        subtitle: "No active agents",
        activeCount: 0,
        updatedAt: nil,
        activities: []
      )
    )
  }

  func getSnapshot(in context: Context, completion: @escaping (AgentActivityEntry) -> Void) {
    let payload = WidgetAppGroup.readJSON(AgentActivityPayload.self, forKind: "AgentActivity")
    completion(AgentActivityEntry(date: Date(), payload: payload))
  }

  func getTimeline(
    in context: Context,
    completion: @escaping (Timeline<AgentActivityEntry>) -> Void
  ) {
    let now = Date()
    guard let payload = WidgetAppGroup.readJSON(AgentActivityPayload.self, forKind: "AgentActivity")
    else {
      completion(Timeline(entries: [AgentActivityEntry(date: now, payload: nil)], policy: .never))
      return
    }

    let rows = payload.activities ?? []
    let hasInFlight = rows.contains { $0.phase != "completed" && $0.phase != "failed" }
    guard hasInFlight else {
      completion(
        Timeline(entries: [AgentActivityEntry(date: now, payload: payload)], policy: .never)
      )
      return
    }

    let staleAt =
      payload.staleAt.map { Date(timeIntervalSince1970: $0 / 1000) }
      ?? (payload.updatedAt.flatMap(parseIsoDate) ?? now)
        .addingTimeInterval(agentActivityStaleAfterSeconds)
    var stalePayload = payload
    stalePayload.attentionCount = 0
    stalePayload.activities = AgentPhaseStyle.staleRows(
      rows,
      outOfDateLabel: payload.text?.outOfDate ?? "Out of date"
    )

    if staleAt <= now {
      completion(
        Timeline(entries: [AgentActivityEntry(date: now, payload: stalePayload)], policy: .never)
      )
    } else {
      completion(
        Timeline(
          entries: [
            AgentActivityEntry(date: now, payload: payload),
            AgentActivityEntry(date: staleAt, payload: stalePayload),
          ],
          policy: .never
        )
      )
    }
  }
}

struct AgentActivityWidget: Widget {
  static let kind = "AgentActivity"

  var body: some WidgetConfiguration {
    StaticConfiguration(kind: Self.kind, provider: AgentActivityTimelineProvider()) { entry in
      AgentActivityWidgetView(entry: entry)
    }
    .configurationDisplayName("Agent Activity")
    .description("See running agents and pending approvals at a glance.")
    .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular])
  }
}

private struct AgentActivityWidgetView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.widgetRenderingMode) private var renderingMode
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  let entry: AgentActivityEntry

  var body: some View {
    let props = entry.payload
    let text = props?.text
    let accessory = family == .accessoryRectangular
    let small = family == .systemSmall
    let monochrome =
      renderingMode == .accented || renderingMode == .vibrant || isLuminanceReduced

    let loaded = props?.activities != nil
    let rows = (props?.activities ?? []).sorted {
      AgentPhaseStyle.priority($0.phase) < AgentPhaseStyle.priority($1.phase)
    }
    let shown = Array(rows.prefix(accessory || small ? 2 : 4))
    let attentionCount = props?.totalAttentionCount ?? 0
    let workingCount = rows.filter { $0.phase == "running" || $0.phase == "starting" }.count
    let activeCount = props?.activeCount ?? workingCount

    let summary: String = {
      if attentionCount > 0 {
        let table = small ? text?.needYou : text?.needAttention
        return table?[String(attentionCount)]
          ?? "\(attentionCount) need\(attentionCount == 1 ? "s" : "") \(small ? "you" : "attention")"
      }
      if workingCount > 0 {
        return text?.active?[String(activeCount)] ?? "\(activeCount) active"
      }
      if rows.contains(where: { $0.phase == "stale" }) {
        return text?.outOfDate ?? "Out of date"
      }
      if rows.contains(where: { $0.phase == "failed" }) {
        return text?.failed ?? "Failed"
      }
      if !rows.isEmpty {
        return text?.done ?? "Done"
      }
      return ""
    }()

    let summaryTint: Color = rows.first.map {
      AgentPhaseStyle.color($0.phase, colorScheme: colorScheme, monochrome: monochrome)
    } ?? .secondary

    let emptyMessage = loaded
      ? (props?.subtitle ?? text?.noActiveAgents ?? "No active agents")
      : "Open T3 Code to load agent activity"

    let deepLinkURL = WidgetAppGroup.deepLinkURL(from: rows.first?.deepLink)
    let background: Color = accessory
      ? .clear
      : Color(hex: colorScheme == .light ? "#ffffff" : "#1c1c1e")

    VStack(alignment: .leading, spacing: accessory ? 2 : 8) {
      HStack(spacing: 6) {
        if !accessory {
          T3MarkLogo(height: 13, color: .primary)
        }
        Text(summary.isEmpty && accessory ? "T3 Code" : summary)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(accessory ? .primary : summaryTint)
          .lineLimit(1)
        Spacer(minLength: 0)
      }
      if !shown.isEmpty {
        VStack(alignment: .leading, spacing: accessory ? 1 : small ? 6 : 5) {
          ForEach(Array(shown.enumerated()), id: \.offset) { _, row in
            if small || accessory {
              VStack(alignment: .leading, spacing: 1) {
                Text(row.threadTitle)
                  .font(.system(size: accessory ? 13 : 12, weight: .semibold))
                  .foregroundStyle(.primary)
                  .lineLimit(1)
                Text(row.status)
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(
                    AgentPhaseStyle.color(
                      row.phase,
                      colorScheme: colorScheme,
                      monochrome: monochrome
                    )
                  )
                  .lineLimit(1)
              }
            } else {
              AgentActivityRowLink(row: row) {
                HStack(spacing: 7) {
                  Text(row.threadTitle)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                  Text(row.projectTitle)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                  Spacer(minLength: 8)
                  Text(row.status)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(
                      AgentPhaseStyle.color(
                        row.phase,
                        colorScheme: colorScheme,
                        monochrome: monochrome
                      )
                    )
                    .layoutPriority(1)
                }
              }
            }
          }
        }
      } else {
        Text(emptyMessage)
          .font(.system(size: 12))
          .foregroundStyle(.secondary)
          .lineLimit(2)
      }
      if !accessory {
        Spacer(minLength: 0)
      }
    }
    .widgetURL(deepLinkURL)
    .containerBackground(background, for: .widget)
  }
}
