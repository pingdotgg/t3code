import ActivityKit
import SwiftUI
import WidgetKit

@available(iOS 16.2, *)
struct AgentActivityLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: LiveActivityAttributes.self) { context in
      AgentActivityBannerContainer(context: context)
    } dynamicIsland: { context in
      let model = AgentActivityLiveModel(context: context)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 5) {
            T3MarkLogo(height: 15, color: model.tint(for: .dark, monochrome: false))
            Text(model.allDone || context.isStale ? model.activeLabel : "\(model.activeCount)")
              .font(.system(size: 13, weight: .bold))
              .foregroundStyle(model.tint(for: .dark, monochrome: false))
          }
          .padding(.leading, 4)
          .padding(.vertical, 4)
        }
        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(model.ordered.prefix(3).enumerated()), id: \.offset) { _, row in
              AgentActivityCompactRow(
                row: row,
                colorScheme: .dark,
                monochrome: false,
                isLuminanceReduced: false
              )
            }
          }
          .padding(.vertical, 2)
          .padding(.horizontal, 8)
          .widgetURL(model.deepLinkURL)
        }
      } compactLeading: {
        T3MarkLogo(height: 14, color: model.tint(for: .dark, monochrome: false))
          .widgetURL(model.deepLinkURL)
      } compactTrailing: {
        if model.showCompactGlyph {
          Image(systemName: AgentPhaseStyle.symbol(model.heroRow?.phase ?? "running"))
            .resizable()
            .aspectRatio(contentMode: .fit)
            .frame(width: 14, height: 14)
            .foregroundStyle(model.tint(for: .dark, monochrome: false))
            .accessibilityLabel(model.agentsLabel)
            .widgetURL(model.deepLinkURL)
        } else {
          Text(model.compactTrailingLabel)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(model.tint(for: .dark, monochrome: false))
            .lineLimit(1)
            .minimumScaleFactor(0.5)
            .widgetURL(model.deepLinkURL)
        }
      } minimal: {
        if let hero = model.heroRow {
          Image(systemName: AgentPhaseStyle.symbol(hero.phase))
            .resizable()
            .aspectRatio(contentMode: .fit)
            .frame(width: 13, height: 13)
            .foregroundStyle(
              AgentPhaseStyle.color(hero.phase, colorScheme: .dark, monochrome: false)
            )
            .widgetURL(model.deepLinkURL)
        } else {
          T3MarkLogo(height: 11, color: model.tint(for: .dark, monochrome: false))
            .widgetURL(model.deepLinkURL)
        }
      }
      .widgetURL(model.deepLinkURL)
    }
    .supplementalFamiliesIfAvailable()
  }
}

private extension WidgetConfiguration {
  func supplementalFamiliesIfAvailable() -> some WidgetConfiguration {
    if #available(iOS 18.0, iOSApplicationExtension 18.0, *) {
      return self.supplementalActivityFamilies([.small, .medium])
    } else {
      return self
    }
  }
}

@available(iOS 16.2, *)
private struct AgentActivityLiveModel {
  let payload: AgentActivityPayload
  let ordered: [AgentActivityRow]
  let attentionRows: [AgentActivityRow]
  let attentionRow: AgentActivityRow?
  let failedRow: AgentActivityRow?
  let heroRow: AgentActivityRow?
  let activeCount: Int
  let allDone: Bool
  let isStale: Bool
  let deepLinkURL: URL?

  init(context: ActivityViewContext<LiveActivityAttributes>) {
    let decoded = WidgetAppGroup.decodeJSON(AgentActivityPayload.self, from: context.state.props)
      ?? AgentActivityPayload()
    self.payload = decoded
    self.isStale = context.isStale

    let rawActivities = decoded.activities ?? []
    let activities = context.isStale
      ? AgentPhaseStyle.staleRows(rawActivities, outOfDateLabel: decoded.text?.outOfDate ?? "Out of date")
      : rawActivities
    self.ordered = activities.sorted {
      AgentPhaseStyle.priority($0.phase) < AgentPhaseStyle.priority($1.phase)
    }
    self.attentionRows = activities.filter {
      $0.phase == "waiting_for_approval" || $0.phase == "waiting_for_input"
    }
    self.attentionRow = attentionRows.first
    self.failedRow = activities.first { $0.phase == "failed" }
    self.heroRow = attentionRow ?? failedRow ?? ordered.first
    self.activeCount = decoded.activeCount ?? 0
    self.allDone = activeCount == 0

    let linkRow = attentionRow ?? ordered.first
    self.deepLinkURL = WidgetAppGroup.deepLinkURL(from: linkRow?.deepLink)
      ?? context.attributes.url.flatMap(URL.init(string:))
  }

  var text: AgentActivityText? { payload.text }

  var doneLabel: String {
    failedRow != nil ? (text?.failed ?? "Failed") : (text?.done ?? "Done")
  }

  var outcomeLabel: String {
    failedRow != nil
      ? (text?.workFailed ?? "Agent work failed")
      : (text?.workCompleted ?? "Agent work completed")
  }

  var agentsLabel: String {
    if allDone { return outcomeLabel }
    if isStale { return text?.statusOutOfDate ?? "Agent status out of date" }
    return text?.activeAgents?[String(activeCount)]
      ?? "\(activeCount) active \(activeCount == 1 ? "agent" : "agents")"
  }

  var attentionSuffix: String {
    guard !attentionRows.isEmpty else { return "" }
    return text?.needAttention?[String(attentionRows.count)]
      ?? "\(attentionRows.count) need\(attentionRows.count == 1 ? "s" : "") attention"
  }

  var activeLabel: String {
    if allDone { return doneLabel }
    if isStale { return text?.outOfDate ?? "Out of date" }
    return text?.active?[String(activeCount)] ?? "\(activeCount) active"
  }

  var showCompactGlyph: Bool {
    attentionRow == nil && failedRow == nil && !allDone && !isStale
  }

  var summary: String {
    attentionSuffix.isEmpty ? activeLabel : attentionSuffix
  }

  var compactTrailingLabel: String {
    if let attentionRow {
      return attentionRow.phase == "waiting_for_approval"
        ? (text?.approval ?? "Approval")
        : (text?.input ?? "Input")
    }
    if failedRow != nil {
      return text?.failed ?? "Failed"
    }
    return activeLabel
  }

  func tint(for colorScheme: ColorScheme, monochrome: Bool, isLuminanceReduced: Bool = false) -> Color {
    AgentPhaseStyle.color(
      heroRow?.phase,
      colorScheme: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
  }

  func headerTint(for colorScheme: ColorScheme, monochrome: Bool, isLuminanceReduced: Bool = false) -> Color {
    let phase = attentionRow?.phase ?? failedRow?.phase ?? heroRow?.phase
    return AgentPhaseStyle.color(
      phase,
      colorScheme: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
  }
}

@available(iOS 16.2, *)
private struct AgentActivityBannerContainer: View {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.widgetRenderingMode) private var renderingMode
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  let context: ActivityViewContext<LiveActivityAttributes>

  var body: some View {
    let model = AgentActivityLiveModel(context: context)
    let monochrome = renderingMode == .accented || renderingMode == .vibrant
    if #available(iOS 18.0, iOSApplicationExtension 18.0, *) {
      AgentActivityAdaptiveBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    } else {
      AgentActivityMediumBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    }
  }
}

@available(iOS 18.0, iOSApplicationExtension 18.0, *)
private struct AgentActivityAdaptiveBanner: View {
  @Environment(\.activityFamily) private var activityFamily
  let model: AgentActivityLiveModel
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  var body: some View {
    if activityFamily == .small {
      AgentActivitySmallBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    } else {
      AgentActivityMediumBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    }
  }
}

@available(iOS 16.2, *)
private struct AgentActivityMediumBanner: View {
  let model: AgentActivityLiveModel
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  private var backgroundTint: Color? {
    if #available(iOS 26.0, iOSApplicationExtension 26.0, *) {
      return .clear
    }
    return nil
  }

  var body: some View {
    let headerColor = model.headerTint(
      for: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
    VStack(alignment: .leading, spacing: 6) {
      ZStack {
        HStack(spacing: 0) {
          T3MarkLogo(height: 13, color: .primary)
          Spacer(minLength: 0)
        }
        HStack(spacing: 6) {
          Spacer(minLength: 0)
          Text(model.agentsLabel)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(model.allDone ? headerColor : .primary)
            .lineLimit(1)
          if !model.attentionSuffix.isEmpty {
            Text("·")
              .font(.system(size: 13))
              .foregroundStyle(.secondary)
            Text(model.attentionSuffix)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(headerColor)
              .lineLimit(1)
          }
          Spacer(minLength: 0)
        }
      }
      ForEach(Array(model.ordered.prefix(5).enumerated()), id: \.offset) { _, row in
        AgentActivityCompactRow(
          row: row,
          colorScheme: colorScheme,
          monochrome: monochrome,
          isLuminanceReduced: isLuminanceReduced
        )
      }
    }
    .padding(14)
    .activityBackgroundTint(backgroundTint)
    .widgetURL(model.deepLinkURL)
  }
}

@available(iOS 16.2, *)
private struct AgentActivitySmallBanner: View {
  let model: AgentActivityLiveModel
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  var body: some View {
    let headerColor = model.headerTint(
      for: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 7) {
        T3MarkLogo(height: 14, color: .primary)
        Text(model.attentionRows.isEmpty ? model.activeLabel : model.summary)
          .font(.system(size: 13, weight: .bold))
          .foregroundStyle(headerColor)
          .lineLimit(1)
        Spacer(minLength: 6)
      }
      if let row = model.ordered.first {
        HStack(spacing: 7) {
          Text(row.threadTitle)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(.primary)
            .lineLimit(1)
          Spacer(minLength: 6)
          Text(row.status)
            .font(.system(size: 11))
            .foregroundStyle(
              AgentPhaseStyle.color(
                row.phase,
                colorScheme: colorScheme,
                monochrome: monochrome,
                isLuminanceReduced: isLuminanceReduced
              )
            )
            .lineLimit(1)
        }
      }
    }
    .padding(10)
    .widgetURL(model.deepLinkURL)
  }
}

/// widgetURL covers the whole card, so each row links to its own thread.
struct AgentActivityRowLink<Content: View>: View {
  let row: AgentActivityRow
  @ViewBuilder let content: Content

  var body: some View {
    if let url = WidgetAppGroup.deepLinkURL(from: row.deepLink) {
      Link(destination: url) { content }
        .buttonStyle(.plain)
    } else {
      content
    }
  }
}

private struct AgentActivityCompactRow: View {
  let row: AgentActivityRow
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  var body: some View {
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
              monochrome: monochrome,
              isLuminanceReduced: isLuminanceReduced
            )
          )
          .layoutPriority(1)
      }
    }
  }
}
