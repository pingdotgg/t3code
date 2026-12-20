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

    let showUsed = props?.showUsed == true
    let text = props?.text
    let refreshText = text?.refresh ?? "Open T3 to refresh"
    let noSessionText = text?.noSessionLimit ?? "No session limit reported"
    let noWeeklyText = text?.noWeeklyLimit ?? "No weekly limit reported"
    let subscriptionRemainingText = text?.subscriptionRemaining ?? "Subscription remaining"
    let subscriptionUsedText = text?.subscriptionUsed ?? "Subscription used"
    let percentTemplate = showUsed
      ? (text?.percentUsed ?? "{used}% used")
      : (text?.percentLeft ?? "{remaining}% left")
    let percentToken = showUsed ? "{used}" : "{remaining}"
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

    let deepLinkURL = props?.url.flatMap(URL.init(string:))
      ?? URL(string: "\(WidgetAppGroup.urlScheme)://settings/usage?tab=limits")

    let content = VStack(alignment: .leading, spacing: accessory || dense ? 2 : 6) {
      if providers.isEmpty {
        Text(noLimitsText)
          .font(.caption)
          .foregroundStyle(secondaryColor)
      } else if compact {
        VStack(alignment: .leading, spacing: accessory || dense ? 4 : 8) {
          ForEach(providers) { provider in
            providerColumn(
              provider: provider,
              nowMs: nowMs,
              accessory: accessory,
              compact: compact,
              dense: dense,
              limit: limit,
              monochrome: monochrome,
              primaryColor: primaryColor,
              secondaryColor: secondaryColor,
              dangerColor: dangerColor,
              refreshText: refreshText,
              noSessionText: noSessionText,
              noWeeklyText: noWeeklyText,
              subscriptionRemainingText: subscriptionRemainingText,
              subscriptionUsedText: subscriptionUsedText,
              showUsed: showUsed,
              percentTemplate: percentTemplate,
              percentToken: percentToken,
              notApplicableText: notApplicableText,
              openAppText: openAppText,
              moreInApp: moreInApp
            )
          }
        }
      } else {
        HStack(alignment: .top, spacing: 16) {
          ForEach(providers) { provider in
            providerColumn(
              provider: provider,
              nowMs: nowMs,
              accessory: accessory,
              compact: compact,
              dense: dense,
              limit: limit,
              monochrome: monochrome,
              primaryColor: primaryColor,
              secondaryColor: secondaryColor,
              dangerColor: dangerColor,
              refreshText: refreshText,
              noSessionText: noSessionText,
              noWeeklyText: noWeeklyText,
              subscriptionRemainingText: subscriptionRemainingText,
              subscriptionUsedText: subscriptionUsedText,
              showUsed: showUsed,
              percentTemplate: percentTemplate,
              percentToken: percentToken,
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

  private func displayPercent(_ remaining: Int, showUsed: Bool) -> Int {
    let value = showUsed ? 100 - remaining : remaining
    return max(0, min(100, value))
  }

  @ViewBuilder
  private func providerColumn(
    provider: SubscriptionUsageProvider,
    nowMs: Double,
    accessory: Bool,
    compact: Bool,
    dense: Bool,
    limit: Int,
    monochrome: Bool,
    primaryColor: Color,
    secondaryColor: Color,
    dangerColor: Color,
    refreshText: String,
    noSessionText: String,
    noWeeklyText: String,
    subscriptionRemainingText: String,
    subscriptionUsedText: String,
    showUsed: Bool,
    percentTemplate: String,
    percentToken: String,
    notApplicableText: String,
    openAppText: String,
    moreInApp: [String: String]
  ) -> some View {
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
    let barTint: Color = provider.name == "Claude" ? Color(hex: "#d97757") : Color(hex: "#8e8e93")

    if accessory {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 4) {
          Text(tightest.map { "\(provider.name) · \($0.label)" } ?? provider.name)
            .font(.caption.weight(.semibold))
            .lineLimit(1)
            .foregroundStyle(primaryColor)
          Spacer(minLength: 2)
          Text(
            tightest.map {
              percentTemplate.replacingOccurrences(
                of: percentToken,
                with: "\(displayPercent($0.remaining, showUsed: showUsed))"
              )
            } ?? (period != .auto && !stale && !provider.windows.isEmpty ? notApplicableText : openAppText)
          )
          .font(.caption.weight(.semibold))
          .lineLimit(1)
          .layoutPriority(1)
          .foregroundStyle(primaryColor)
        }
        if let tightest {
          ProgressView(value: Double(displayPercent(tightest.remaining, showUsed: showUsed)) / 100.0)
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

        if !compact || shown.isEmpty {
          Text(detail == subscriptionRemainingText || detail == subscriptionUsedText ? " " : detail)
            .font(.caption2)
            .foregroundStyle(secondaryColor)
            .lineLimit(1)
        }

        ForEach(shown) { window in
          let displayed = displayPercent(window.remaining, showUsed: showUsed)
          VStack(alignment: .leading, spacing: dense ? 1 : 2) {
            HStack(spacing: 4) {
              Text(window.label)
                .font(compact || dense ? .caption2 : .caption)
                .foregroundStyle(secondaryColor)
                .lineLimit(1)
              Spacer(minLength: 2)
              Text(
                percentTemplate.replacingOccurrences(
                  of: percentToken,
                  with: "\(displayed)"
                )
              )
              .font((compact || dense ? Font.caption2 : Font.caption).weight(.semibold))
              .lineLimit(1)
              .layoutPriority(1)
              .foregroundStyle(window.remaining <= 10 && !monochrome ? dangerColor : primaryColor)
            }
            if monochrome {
              ProgressView(value: Double(displayed) / 100.0)
                .progressViewStyle(.linear)
                .frame(height: 4)
            } else {
              ProgressView(value: Double(displayed) / 100.0)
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

        if !compact && !stale && hiddenCount > 0 {
          Text(moreInApp[String(hiddenCount)] ?? "\(hiddenCount) more in T3")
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
