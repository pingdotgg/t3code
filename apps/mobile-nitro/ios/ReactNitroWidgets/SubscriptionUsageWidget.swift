import AppIntents
import SwiftUI
import WidgetKit

enum UsagePeriodOption: String, AppEnum {
  case auto
  case session
  case weekly

  static var typeDisplayRepresentation: TypeDisplayRepresentation {
    TypeDisplayRepresentation(name: "Usage Period")
  }

  static var caseDisplayRepresentations: [UsagePeriodOption: DisplayRepresentation] {
    [
      .auto: DisplayRepresentation(title: "Auto"),
      .session: DisplayRepresentation(title: "Session"),
      .weekly: DisplayRepresentation(title: "Weekly"),
    ]
  }
}

struct SubscriptionUsageConfigurationIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Subscription Usage"
  static let description = IntentDescription("Choose which usage windows to show per provider.")

  @Parameter(title: "Codex Period", default: .auto)
  var codexPeriod: UsagePeriodOption

  @Parameter(title: "Claude Period", default: .auto)
  var claudePeriod: UsagePeriodOption
}

struct SubscriptionUsageEntry: TimelineEntry {
  let date: Date
  let configuration: SubscriptionUsageConfigurationIntent
  let payload: SubscriptionUsagePayload?
}

struct SubscriptionUsageTimelineProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> SubscriptionUsageEntry {
    SubscriptionUsageEntry(
      date: Date(),
      configuration: SubscriptionUsageConfigurationIntent(),
      payload: nil
    )
  }

  func snapshot(
    for configuration: SubscriptionUsageConfigurationIntent,
    in context: Context
  ) async -> SubscriptionUsageEntry {
    let payload = WidgetAppGroup.readJSON(SubscriptionUsagePayload.self, forKind: "SubscriptionUsage")
    return SubscriptionUsageEntry(date: Date(), configuration: configuration, payload: payload)
  }

  func timeline(
    for configuration: SubscriptionUsageConfigurationIntent,
    in context: Context
  ) async -> Timeline<SubscriptionUsageEntry> {
    let now = Date()
    let nowMs = now.timeIntervalSince1970 * 1000
    guard let payload = WidgetAppGroup.readJSON(
      SubscriptionUsagePayload.self,
      forKind: "SubscriptionUsage"
    ) else {
      return Timeline(
        entries: [SubscriptionUsageEntry(date: now, configuration: configuration, payload: nil)],
        policy: .never
      )
    }

    let deadlines = Array(
      Set(payload.providers.map(\.expiresAt).filter { $0 > nowMs })
    ).sorted()

    let dates = [nowMs] + deadlines
    let refreshLabel = payload.text?.refresh ?? "Open T3 to refresh"
    let entries = dates.map { timestampMs -> SubscriptionUsageEntry in
      var entryPayload = payload
      entryPayload.providers = payload.providers.map { provider in
        if !provider.windows.isEmpty && provider.expiresAt > 0 && provider.expiresAt <= timestampMs {
          var expired = provider
          expired.detail = refreshLabel
          expired.windows = []
          expired.totalWindows = 0
          return expired
        }
        return provider
      }
      return SubscriptionUsageEntry(
        date: Date(timeIntervalSince1970: timestampMs / 1000),
        configuration: configuration,
        payload: entryPayload
      )
    }

    return Timeline(entries: entries, policy: .never)
  }
}

struct SubscriptionUsageWidget: Widget {
  static let kind = "SubscriptionUsage"

  var body: some WidgetConfiguration {
    AppIntentConfiguration(
      kind: Self.kind,
      intent: SubscriptionUsageConfigurationIntent.self,
      provider: SubscriptionUsageTimelineProvider()
    ) { entry in
      SubscriptionUsageWidgetView(entry: entry)
    }
    .configurationDisplayName("Subscription Usage")
    .description("Track remaining Codex and Claude subscription limits.")
    .supportedFamilies([
      .systemSmall,
      .systemMedium,
      .systemLarge,
      .systemExtraLarge,
      .accessoryRectangular,
    ])
  }
}

private struct SubscriptionUsageColumn: Identifiable {
  let provider: SubscriptionUsageProvider
  let stale: Bool
  let period: UsagePeriodOption
  let tightest: SubscriptionUsageWindow?
  let shown: [SubscriptionUsageWindow]
  let detail: String
  let hiddenCount: Int
  let showsHidden: Bool

  var id: SubscriptionUsageProvider.ID { provider.id }
}

private struct SubscriptionUsageWidgetView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.widgetRenderingMode) private var renderingMode
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @Environment(\.showsWidgetContainerBackground) private var showsContainerBackground
  let entry: SubscriptionUsageEntry

  var body: some View {
    let props = entry.payload
    let nowMs = max(entry.date.timeIntervalSince1970 * 1000, Date().timeIntervalSince1970 * 1000)
    let accessory = family == .accessoryRectangular
    let compact = family == .systemSmall || accessory
    let dense = family == .systemSmall || family == .systemMedium
    let limit = family == .systemExtraLarge ? 6 : family == .systemLarge ? 4 : 2
    let monochrome = renderingMode != .fullColor || isLuminanceReduced

    let mode = props?.theme?.mode
    let appearance: ColorScheme = {
      if mode == "light" { return .light }
      if mode == "dark" { return .dark }
      return colorScheme
    }()
    let palette: WidgetPalette? =
      !accessory && !monochrome && showsContainerBackground
      ? (appearance == .dark ? props?.theme?.dark : props?.theme?.light)
      : nil
    let primaryColor: Color = palette.map { Color(hex: $0.foreground) } ?? .primary
    let secondaryColor: Color = palette.map { Color(hex: $0.secondary) } ?? .secondary
    let dangerColor: Color = palette.map { Color(hex: $0.danger) }
      ?? Color(hex: appearance == .light ? "#dc2626" : "#fca5a5")

    let text = props?.text
    let refreshText = text?.refresh ?? "Open T3 to refresh"
    let noSessionText = text?.noSessionLimit ?? "No session limit reported"
    let noWeeklyText = text?.noWeeklyLimit ?? "No weekly limit reported"
    let subscriptionRemainingText = text?.subscriptionRemaining ?? "Subscription remaining"
    let percentLeftTemplate = text?.percentLeft ?? "{remaining}% left"
    let notApplicableText = text?.notApplicable ?? "N/A"
    let openAppText = text?.openApp ?? "Open T3"
    let noLimitsText = text?.noLimits ?? "No subscription limits available."
    let asOfTemplate = text?.asOf ?? "As of {time}"
    let tapToConnectText = text?.tapToConnect ?? "Tap to connect in T3"
    let moreInApp = text?.moreInApp ?? [:]

    let providers = props?.providers ?? [
      SubscriptionUsageProvider(
        name: "Codex",
        detail: "Open T3 to connect",
        windows: [],
        expiresAt: 0,
        totalWindows: 0
      ),
      SubscriptionUsageProvider(
        name: "Claude",
        detail: "Open T3 to connect",
        windows: [],
        expiresAt: 0,
        totalWindows: 0
      ),
    ]

    let columns = providers.map {
      usageColumn(
        provider: $0,
        nowMs: nowMs,
        accessory: accessory,
        compact: compact,
        limit: limit,
        refreshText: refreshText,
        noSessionText: noSessionText,
        noWeeklyText: noWeeklyText
      )
    }
    // Short cards have no room for a blank detail line unless it aligns the rows with another column.
    let showsDetail = !dense || columns.contains { $0.detail != subscriptionRemainingText }
    let textSizeLimit = dense
      ? maxTextSize(columns: columns, compact: compact, showsDetail: showsDetail)
      : .accessibility5

    let deepLinkURL = props?.url.flatMap(URL.init(string:))
      ?? URL(string: "\(WidgetAppGroup.urlScheme)://settings/usage?tab=limits")

    let content = VStack(alignment: .leading, spacing: accessory || dense ? 2 : 6) {
      if providers.isEmpty {
        Text(noLimitsText)
          .font(.caption)
          .foregroundStyle(secondaryColor)
      } else if compact {
        VStack(alignment: .leading, spacing: accessory || dense ? 4 : 8) {
          ForEach(columns) { column in
            providerColumn(
              column: column,
              accessory: accessory,
              compact: compact,
              dense: dense,
              showsDetail: showsDetail,
              monochrome: monochrome,
              primaryColor: primaryColor,
              secondaryColor: secondaryColor,
              dangerColor: dangerColor,
              subscriptionRemainingText: subscriptionRemainingText,
              percentLeftTemplate: percentLeftTemplate,
              notApplicableText: notApplicableText,
              openAppText: openAppText,
              moreInApp: moreInApp
            )
          }
        }
      } else {
        HStack(alignment: .top, spacing: 16) {
          ForEach(columns) { column in
            providerColumn(
              column: column,
              accessory: accessory,
              compact: compact,
              dense: dense,
              showsDetail: showsDetail,
              monochrome: monochrome,
              primaryColor: primaryColor,
              secondaryColor: secondaryColor,
              dangerColor: dangerColor,
              subscriptionRemainingText: subscriptionRemainingText,
              percentLeftTemplate: percentLeftTemplate,
              notApplicableText: notApplicableText,
              openAppText: openAppText,
              moreInApp: moreInApp
            )
          }
        }
      }

      if !accessory {
        Spacer(minLength: 0)
        Text(footerText(checkedAt: props?.checkedAt ?? 0, asOfTemplate: asOfTemplate, tapToConnect: tapToConnectText))
          .font(.caption2)
          .foregroundStyle(secondaryColor)
          .lineLimit(1)
      }
    }
    .widgetURL(deepLinkURL)
    .dynamicTypeSize(...textSizeLimit)

    if let palette {
      content
        .environment(\.colorScheme, appearance)
        .containerBackground(Color(hex: palette.background), for: .widget)
    } else {
      content
        .containerBackground(.clear, for: .widget)
    }
  }

  private func footerText(checkedAt: Double, asOfTemplate: String, tapToConnect: String) -> String {
    guard checkedAt > 0 else { return tapToConnect }
    let formatted = Date(timeIntervalSince1970: checkedAt / 1000).formatted(
      date: .abbreviated,
      time: .shortened
    )
    return asOfTemplate.replacingOccurrences(of: "{time}", with: formatted)
  }

  private func usageColumn(
    provider: SubscriptionUsageProvider,
    nowMs: Double,
    accessory: Bool,
    compact: Bool,
    limit: Int,
    refreshText: String,
    noSessionText: String,
    noWeeklyText: String
  ) -> SubscriptionUsageColumn {
    let stale = !provider.windows.isEmpty && provider.expiresAt > 0 && nowMs >= provider.expiresAt
    let period = provider.name == "Claude"
      ? entry.configuration.claudePeriod
      : entry.configuration.codexPeriod
    let filtered = stale
      ? []
      : provider.windows.filter { period == .auto || $0.kind == period.rawValue }
    let tightest = filtered.min(by: { $0.remaining < $1.remaining })
    let compactWindows = [
      filtered.first(where: { $0.kind == "session" }),
      filtered.first(where: { $0.kind == "weekly" }),
    ].compactMap { $0 }

    let shown: [SubscriptionUsageWindow] = {
      if accessory {
        return tightest.map { [$0] } ?? []
      }
      if family == .systemSmall && !compactWindows.isEmpty {
        return compactWindows
      }
      if period == .auto && !compactWindows.isEmpty {
        let rest = filtered.filter { candidate in !compactWindows.contains(candidate) }
        return Array((compactWindows + rest).prefix(limit))
      }
      return Array(filtered.prefix(limit))
    }()

    let detail: String = {
      if stale { return refreshText }
      if period != .auto && filtered.isEmpty && !provider.windows.isEmpty {
        return period == .session ? noSessionText : noWeeklyText
      }
      return provider.detail
    }()

    let total = period == .auto ? (provider.totalWindows ?? filtered.count) : filtered.count
    let hiddenCount = total - limit

    return SubscriptionUsageColumn(
      provider: provider,
      stale: stale,
      period: period,
      tightest: tightest,
      shown: shown,
      detail: detail,
      hiddenCount: hiddenCount,
      showsHidden: !compact && !stale && hiddenCount > 0
    )
  }

  /// WidgetKit clips overflow, so the more rows a short card stacks, the less its text may grow.
  private func maxTextSize(
    columns: [SubscriptionUsageColumn],
    compact: Bool,
    showsDetail: Bool
  ) -> DynamicTypeSize {
    let load = compact
      ? columns.reduce(1) { $0 + $1.shown.count }
      : columns.map { $0.shown.count * 2 + (showsDetail ? 1 : 0) + ($0.showsHidden ? 1 : 0) }.max() ?? 0
    switch load {
    case ..<4: return .accessibility5
    case 4: return .xxLarge
    case 5: return .xLarge
    default: return .large
    }
  }

  @ViewBuilder
  private func providerColumn(
    column: SubscriptionUsageColumn,
    accessory: Bool,
    compact: Bool,
    dense: Bool,
    showsDetail: Bool,
    monochrome: Bool,
    primaryColor: Color,
    secondaryColor: Color,
    dangerColor: Color,
    subscriptionRemainingText: String,
    percentLeftTemplate: String,
    notApplicableText: String,
    openAppText: String,
    moreInApp: [String: String]
  ) -> some View {
    let provider = column.provider
    let period = column.period
    let tightest = column.tightest
    let barTint: Color = provider.name == "Claude" ? Color(hex: "#d97757") : Color(hex: "#8e8e93")

    if accessory {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 4) {
          Text(tightest != nil ? "\(provider.name) · \(tightest!.label)" : provider.name)
            .font(.caption.weight(.semibold))
            .lineLimit(1)
            .foregroundStyle(primaryColor)
          Spacer(minLength: 2)
          Text(
            tightest != nil
              ? percentLeftTemplate.replacingOccurrences(of: "{remaining}", with: "\(tightest!.remaining)")
              : (period != .auto && !column.stale && !provider.windows.isEmpty ? notApplicableText : openAppText)
          )
          .font(.caption.weight(.semibold))
          .lineLimit(1)
          .layoutPriority(1)
          .foregroundStyle(primaryColor)
        }
        if let tightest {
          ProgressView(value: Double(max(0, min(100, tightest.remaining))) / 100.0)
            .progressViewStyle(.linear)
            .frame(height: 4)
        }
      }
    } else {
      VStack(alignment: .leading, spacing: dense ? 1 : compact ? 2 : 4) {
        Text(provider.name)
          .font(compact ? .caption.bold() : .headline.bold())
          .lineLimit(1)
          .foregroundStyle(primaryColor)

        if (!compact && showsDetail) || column.shown.isEmpty {
          Text(column.detail == subscriptionRemainingText ? " " : column.detail)
            .font(.caption2)
            .foregroundStyle(secondaryColor)
            .lineLimit(1)
        }

        ForEach(column.shown) { window in
          VStack(alignment: .leading, spacing: dense ? 1 : 2) {
            HStack(spacing: 4) {
              Text(window.label)
                .font(compact || dense ? .caption2 : .caption)
                .foregroundStyle(secondaryColor)
                .lineLimit(1)
              Spacer(minLength: 2)
              Text(
                percentLeftTemplate.replacingOccurrences(
                  of: "{remaining}",
                  with: "\(window.remaining)"
                )
              )
              .font((compact || dense ? Font.caption2 : Font.caption).weight(.semibold))
              .lineLimit(1)
              .layoutPriority(1)
              .foregroundStyle(window.remaining <= 10 && !monochrome ? dangerColor : primaryColor)
            }
            if monochrome {
              ProgressView(value: Double(max(0, min(100, window.remaining))) / 100.0)
                .progressViewStyle(.linear)
                .frame(height: 4)
            } else {
              ProgressView(value: Double(max(0, min(100, window.remaining))) / 100.0)
                .progressViewStyle(.linear)
                .frame(height: 4)
                .tint(barTint)
            }
            if !compact {
              Text(window.reset)
                .font(.system(size: 10))
                .foregroundStyle(secondaryColor)
                .lineLimit(1)
            }
          }
        }

        if column.showsHidden {
          Text(moreInApp[String(column.hiddenCount)] ?? "\(column.hiddenCount) more in T3")
            .font(.caption2)
            .foregroundStyle(secondaryColor)
            .lineLimit(1)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .fixedSize(horizontal: false, vertical: true)
    }
  }
}
