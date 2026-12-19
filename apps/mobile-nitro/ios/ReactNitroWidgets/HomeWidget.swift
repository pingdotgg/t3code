import AppIntents
import SwiftUI
import WidgetKit

// MARK: - Payload

/// Decodes an array and drops items that fail, so newer element types never blank the widget.
/// `indices` keeps each value's position in the source array: taps are synced by that position.
struct LossyArray<Element: Decodable & Sendable & Hashable>: Decodable, Sendable, Hashable {
  var values: [Element]
  var indices: [Int]

  init(_ values: [Element]) {
    self.values = values
    self.indices = Array(values.indices)
  }

  var indexed: [(index: Int, value: Element)] { Array(zip(indices, values)) }

  // Decodes any value without reading it, which still advances the container.
  private struct Skip: Decodable {
    init(from decoder: Decoder) throws {}
  }

  init(from decoder: Decoder) throws {
    var container = try decoder.unkeyedContainer()
    var values: [Element] = []
    var indices: [Int] = []
    while !container.isAtEnd {
      let index = container.currentIndex
      if let value = try? container.decode(Element.self) {
        values.append(value)
        indices.append(index)
      } else {
        _ = try container.decode(Skip.self)
      }
    }
    self.values = values
    self.indices = indices
  }
}

struct HomeWidgetTextElement: Decodable, Sendable, Hashable {
  var text: String
  var style: String?
  var tone: String?
}

struct HomeWidgetGaugeElement: Decodable, Sendable, Hashable {
  var label: String
  var value: Double
  var valueText: String?
  var tone: String?
}

struct HomeWidgetListItem: Decodable, Sendable, Hashable {
  var text: String
  var detail: String?
  var done: Bool?
}

enum HomeWidgetRowItem: Decodable, Sendable, Hashable {
  case text(HomeWidgetTextElement)
  case gauge(HomeWidgetGaugeElement)
  case button(HomeWidgetButtonElement)

  private enum CodingKeys: String, CodingKey { case type }

  init(from decoder: Decoder) throws {
    let type = try decoder.container(keyedBy: CodingKeys.self).decode(String.self, forKey: .type)
    switch type {
    case "text": self = .text(try HomeWidgetTextElement(from: decoder))
    case "gauge": self = .gauge(try HomeWidgetGaugeElement(from: decoder))
    case "button": self = .button(try HomeWidgetButtonElement(from: decoder))
    default:
      throw DecodingError.dataCorrupted(
        .init(codingPath: decoder.codingPath, debugDescription: "Unknown row item \(type)")
      )
    }
  }
}

enum HomeWidgetElement: Decodable, Sendable, Hashable {
  case text(HomeWidgetTextElement)
  case gauge(HomeWidgetGaugeElement)
  case list(LossyArray<HomeWidgetListItem>, toggleable: Bool)
  case row([HomeWidgetRowItem])
  case button(HomeWidgetButtonElement)
  case counter(HomeWidgetCounterElement)

  private enum CodingKeys: String, CodingKey { case type, items, toggleable }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    let type = try container.decode(String.self, forKey: .type)
    switch type {
    case "text": self = .text(try HomeWidgetTextElement(from: decoder))
    case "gauge": self = .gauge(try HomeWidgetGaugeElement(from: decoder))
    case "list":
      self = .list(
        try container.decode(LossyArray<HomeWidgetListItem>.self, forKey: .items),
        toggleable: (try? container.decode(Bool.self, forKey: .toggleable)) ?? false
      )
    case "button": self = .button(try HomeWidgetButtonElement(from: decoder))
    case "counter": self = .counter(try HomeWidgetCounterElement(from: decoder))
    case "row":
      let items = try container.decode(LossyArray<HomeWidgetRowItem>.self, forKey: .items).values
      guard !items.isEmpty else {
        throw DecodingError.dataCorrupted(
          .init(codingPath: decoder.codingPath, debugDescription: "Empty row")
        )
      }
      self = .row(items)
    default:
      throw DecodingError.dataCorrupted(
        .init(codingPath: decoder.codingPath, debugDescription: "Unknown element \(type)")
      )
    }
  }
}

struct HomeWidgetItem: Decodable, Sendable, Hashable, Identifiable {
  var key: String
  var widgetId: String?
  var environmentId: String?
  /// The thread a prompt button sends to; absent when no thread set the widget.
  var threadId: String?
  var title: String
  var environmentLabel: String
  var elements: LossyArray<HomeWidgetElement>
  var link: String?
  var updatedAt: String

  var id: String { key }

  var updatedDate: Date? { HomeWidgetDates.parse(updatedAt) }
}

struct HomeWidgetText: Decodable, Sendable, Hashable {
  var empty: String?
  var deleted: String?
  var chooseWidget: String?
  var updated: String?
}

struct HomeWidgetPayload: Decodable, Sendable, Hashable {
  var theme: WidgetTheme?
  var text: HomeWidgetText?
  var widgets: LossyArray<HomeWidgetItem>
}

enum HomeWidgetDates {
  static func parse(_ raw: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: raw) { return date }
    return ISO8601DateFormatter().date(from: raw)
  }
}

enum HomeWidgetStore {
  static let kind = "HomeWidget"

  static func payload() -> HomeWidgetPayload? {
    WidgetAppGroup.readJSON(HomeWidgetPayload.self, forKind: kind)
  }

  static func newestFirst(_ widgets: [HomeWidgetItem]) -> [HomeWidgetItem] {
    widgets.sorted { ($0.updatedDate ?? .distantPast) > ($1.updatedDate ?? .distantPast) }
  }
}

// MARK: - Configuration

struct HomeWidgetEntity: AppEntity {
  let id: String
  let title: String
  let environmentLabel: String

  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Widget"
  static let defaultQuery = HomeWidgetQuery()

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(title)", subtitle: "\(environmentLabel)")
  }

  init(_ item: HomeWidgetItem) {
    id = item.key
    title = item.title
    environmentLabel = item.environmentLabel
  }
}

struct HomeWidgetQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [HomeWidgetEntity] {
    let widgets = HomeWidgetStore.payload()?.widgets.values ?? []
    return identifiers.compactMap { id in
      widgets.first { $0.key == id }.map(HomeWidgetEntity.init)
    }
  }

  func suggestedEntities() async throws -> [HomeWidgetEntity] {
    HomeWidgetStore.newestFirst(HomeWidgetStore.payload()?.widgets.values ?? [])
      .map(HomeWidgetEntity.init)
  }
}

struct HomeWidgetConfigurationIntent: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Agent Widget"
  static let description = IntentDescription("Choose a widget an agent made in T3 Code.")

  @Parameter(title: "Widget")
  var widget: HomeWidgetEntity?
}

// MARK: - Timeline

struct HomeWidgetEntry: TimelineEntry {
  enum Content {
    case widget(HomeWidgetItem)
    case deleted
    case empty
  }

  let date: Date
  let content: Content
  let payload: HomeWidgetPayload?
}

struct HomeWidgetTimelineProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> HomeWidgetEntry {
    HomeWidgetEntry(date: Date(), content: .empty, payload: nil)
  }

  func snapshot(
    for configuration: HomeWidgetConfigurationIntent,
    in context: Context
  ) async -> HomeWidgetEntry {
    entry(for: configuration)
  }

  func timeline(
    for configuration: HomeWidgetConfigurationIntent,
    in context: Context
  ) async -> Timeline<HomeWidgetEntry> {
    // The app reloads this kind on every write, so nothing here expires by itself.
    Timeline(entries: [entry(for: configuration)], policy: .never)
  }

  private func entry(for configuration: HomeWidgetConfigurationIntent) -> HomeWidgetEntry {
    let payload = HomeWidgetStore.payload()
    let widgets = payload?.widgets.values ?? []
    let content: HomeWidgetEntry.Content
    if let selected = configuration.widget {
      content = widgets.first { $0.key == selected.id }.map { .widget($0) } ?? .deleted
    } else if let newest = HomeWidgetStore.newestFirst(widgets).first {
      content = .widget(newest)
    } else {
      content = .empty
    }
    return HomeWidgetEntry(date: Date(), content: content, payload: payload)
  }
}

struct HomeWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(
      kind: HomeWidgetStore.kind,
      intent: HomeWidgetConfigurationIntent.self,
      provider: HomeWidgetTimelineProvider()
    ) { entry in
      HomeWidgetView(entry: entry)
    }
    .configurationDisplayName("Custom Widget")
    .description("Show a widget an agent made for you in T3 Code.")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
  }
}

// MARK: - Views

private struct HomeWidgetColors {
  let primary: Color
  let secondary: Color
  let track: Color
  let danger: Color
  let appearance: ColorScheme
  let monochrome: Bool

  func tone(_ tone: String?, fallback: Color? = nil) -> Color {
    if monochrome {
      return tone == "secondary" ? secondary : primary
    }
    let light = appearance == .light
    switch tone {
    case "secondary": return secondary
    case "danger": return danger
    case "accent": return Color(hex: light ? "#0284c7" : "#7dd3fc")
    case "success": return Color(hex: light ? "#059669" : "#6ee7b7")
    case "warning": return Color(hex: light ? "#d97706" : "#fcd34d")
    case "primary": return primary
    default: return fallback ?? primary
    }
  }
}

private struct HomeWidgetView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.widgetRenderingMode) private var renderingMode
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  @Environment(\.showsWidgetContainerBackground) private var showsContainerBackground
  let entry: HomeWidgetEntry

  var body: some View {
    let monochrome = renderingMode != .fullColor || isLuminanceReduced
    let mode = entry.payload?.theme?.mode
    let appearance: ColorScheme = {
      if mode == "light" { return .light }
      if mode == "dark" { return .dark }
      return colorScheme
    }()
    let palette: WidgetPalette? =
      !monochrome && showsContainerBackground
      ? (appearance == .dark ? entry.payload?.theme?.dark : entry.payload?.theme?.light)
      : nil
    let colors = HomeWidgetColors(
      primary: palette.map { Color(hex: $0.foreground) } ?? .primary,
      secondary: palette.map { Color(hex: $0.secondary) } ?? .secondary,
      track: palette.map { Color(hex: $0.track) } ?? Color.secondary.opacity(0.25),
      danger: palette.map { Color(hex: $0.danger) }
        ?? Color(hex: appearance == .light ? "#dc2626" : "#fca5a5"),
      appearance: appearance,
      monochrome: monochrome
    )

    let content = Group {
      switch entry.content {
      case .widget(let item):
        HomeWidgetBody(
          item: item,
          edits: HomeWidgetEditStore.edits(key: item.key),
          colors: colors,
          family: family,
          updatedTemplate: entry.payload?.text?.updated
        )
          .widgetURL(WidgetAppGroup.deepLinkURL(from: item.link))
      case .deleted:
        message(entry.payload?.text?.deleted ?? "This widget was deleted", colors: colors)
      case .empty:
        message(entry.payload?.text?.empty ?? "Ask an agent in T3 Code to make a widget", colors: colors)
      }
    }

    if let palette {
      content
        .environment(\.colorScheme, appearance)
        .containerBackground(Color(hex: palette.background), for: .widget)
    } else {
      content
        .containerBackground(.clear, for: .widget)
    }
  }

  private func message(_ text: String, colors: HomeWidgetColors) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      T3MarkLogo(height: 12, color: colors.secondary)
      Spacer(minLength: 0)
      Text(text)
        .font(.footnote)
        .foregroundStyle(colors.secondary)
        .lineLimit(4)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }
}

private struct HomeWidgetBody: View {
  let item: HomeWidgetItem
  let edits: HomeWidgetEdits?
  let colors: HomeWidgetColors
  let family: WidgetFamily
  let updatedTemplate: String?

  private var small: Bool { family == .systemSmall }
  private var listLimit: Int {
    switch family {
    case .systemSmall: return 3
    case .systemMedium: return 4
    default: return 8
    }
  }

  var body: some View {
    TopFittingStack(spacing: small ? 4 : 6) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Text(item.title)
          .font(.caption.weight(.semibold))
          .foregroundStyle(colors.secondary)
          .lineLimit(1)
        Spacer(minLength: 4)
        if !small, let updated = updatedText {
          Text(updated)
            .font(.caption2)
            .foregroundStyle(colors.secondary)
            .lineLimit(1)
        }
      }
      ForEach(item.elements.indexed, id: \.index) { index, element in
        elementView(element, index: index)
      }
    }
    .clipped()
  }

  private var updatedText: String? {
    guard let date = item.updatedDate else { return nil }
    let formatted = Calendar.current.isDateInToday(date)
      ? date.formatted(date: .omitted, time: .shortened)
      : date.formatted(date: .abbreviated, time: .omitted)
    return (updatedTemplate ?? "{time}").replacingOccurrences(of: "{time}", with: formatted)
  }

  @ViewBuilder
  private func elementView(_ element: HomeWidgetElement, index: Int) -> some View {
    switch element {
    case .text(let text):
      textView(text)
    case .gauge(let gauge):
      gaugeView(gauge)
    case .list(let items, let toggleable):
      VStack(alignment: .leading, spacing: small ? 2 : 4) {
        ForEach(items.indexed.prefix(listLimit), id: \.index) { position, listItem in
          let done =
            edits?.done(element: index, item: position, text: listItem.text) ?? listItem.done
          if toggleable {
            Button(
              intent: ToggleHomeWidgetItemIntent(
                key: item.key, element: index, item: position, text: listItem.text,
                done: !(done ?? false))
            ) {
              listItemView(listItem, done: done ?? false)
            }
            .buttonStyle(.plain)
          } else {
            listItemView(listItem, done: done)
          }
        }
      }
    case .row(let items):
      HStack(alignment: .top, spacing: small ? 8 : 12) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, rowItem in
          Group {
            switch rowItem {
            case .text(let text): textView(text)
            case .gauge(let gauge): gaugeView(gauge)
            case .button(let button): buttonView(button)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
    case .button(let button):
      buttonView(button)
    case .counter(let counter):
      counterView(counter, index: index)
    }
  }

  @ViewBuilder
  private func buttonView(_ button: HomeWidgetButtonElement) -> some View {
    let tint = colors.tone(button.tone, fallback: colors.tone("accent"))
    let label = Text(button.label)
      .font(.caption.weight(.semibold))
      .lineLimit(1)
      .minimumScaleFactor(0.8)
      .foregroundStyle(tint)
      .frame(maxWidth: .infinity)
      .padding(.vertical, 5)
      .padding(.horizontal, 8)
      .background(Capsule().fill(tint.opacity(colors.monochrome ? 0.25 : 0.15)))
      .widgetAccentable()
    switch button.action {
    case .url(let url):
      if small {
        // Small widgets take no Link, and before iOS 18 nothing else opens a URL: hide the button.
        if #available(iOS 18.0, *) {
          Button(intent: OpenURLIntent(url)) { label }.buttonStyle(.plain)
        }
      } else {
        Link(destination: url) { label }
      }
    case .prompt(let text):
      if let environmentId = item.environmentId, let threadId = item.threadId {
        Button(
          intent: SendMessageIntent(
            thread: ThreadEntity(environmentId: environmentId, threadId: threadId, title: item.title),
            message: text)
        ) { label }
        .buttonStyle(.plain)
      } else {
        label.opacity(0.5)
      }
    case .runTask(let taskId):
      if let environmentId = item.environmentId {
        Button(
          intent: RunScheduledTaskIntent(
            task: ScheduledTaskEntity(environmentId: environmentId, taskId: taskId, title: button.label))
        ) { label }
        .buttonStyle(.plain)
      } else {
        label.opacity(0.5)
      }
    }
  }

  private func counterView(_ counter: HomeWidgetCounterElement, index: Int) -> some View {
    let value = edits?.value(element: index, label: counter.label) ?? counter.value
    let step = max(counter.step ?? 1, 1)
    let tint = colors.tone(counter.tone, fallback: colors.tone("accent"))
    return VStack(alignment: .leading, spacing: 2) {
      Text(counter.label)
        .font(.caption)
        .foregroundStyle(colors.secondary)
        .lineLimit(1)
      HStack(spacing: small ? 6 : 10) {
        stepButton("minus", counter: counter, index: index, delta: -step, tint: tint)
        Text("\(value)")
          .font(.system(size: small ? 26 : 30, weight: .semibold, design: .rounded).monospacedDigit())
          .foregroundStyle(colors.primary)
          .lineLimit(1)
          .minimumScaleFactor(0.5)
          .frame(maxWidth: .infinity)
          .contentTransition(.numericText(value: Double(value)))
        stepButton("plus", counter: counter, index: index, delta: step, tint: tint)
      }
    }
  }

  private func stepButton(
    _ symbol: String, counter: HomeWidgetCounterElement, index: Int, delta: Int, tint: Color
  ) -> some View {
    Button(
      intent: StepHomeWidgetCounterIntent(
        key: item.key, element: index, label: counter.label, baseValue: counter.value,
        delta: delta)
    ) {
      Image(systemName: symbol)
        .font(.footnote.weight(.bold))
        .foregroundStyle(tint)
        .frame(width: small ? 28 : 32, height: small ? 28 : 32)
        .background(Circle().fill(tint.opacity(colors.monochrome ? 0.25 : 0.15)))
        .widgetAccentable()
    }
    .buttonStyle(.plain)
    .accessibilityLabel(delta < 0 ? "Decrease \(counter.label)" : "Increase \(counter.label)")
  }

  private func textView(_ text: HomeWidgetTextElement) -> some View {
    let font: Font
    var fallback = colors.primary
    var lines = small ? 3 : 4
    switch text.style {
    case "title":
      font = small ? .headline : .title3.weight(.semibold)
      lines = 2
    case "caption":
      font = .caption
      fallback = colors.secondary
    case "metric":
      font = .system(size: small ? 28 : 34, weight: .semibold, design: .rounded).monospacedDigit()
      lines = 1
    default:
      font = small ? .footnote : .subheadline
    }
    return Text(text.text)
      .font(font)
      .foregroundStyle(colors.tone(text.tone, fallback: fallback))
      .lineLimit(lines)
      .minimumScaleFactor(text.style == "metric" ? 0.5 : 0.9)
  }

  private func gaugeView(_ gauge: HomeWidgetGaugeElement) -> some View {
    let value = min(max(gauge.value, 0), 1)
    let tint = colors.tone(gauge.tone, fallback: colors.tone("accent"))
    return VStack(alignment: .leading, spacing: 3) {
      HStack(alignment: .firstTextBaseline, spacing: 4) {
        Text(gauge.label)
          .font(.caption)
          .foregroundStyle(colors.secondary)
          .lineLimit(1)
        Spacer(minLength: 2)
        Text(gauge.valueText ?? "\(Int((value * 100).rounded()))%")
          .font(.caption.weight(.semibold).monospacedDigit())
          .foregroundStyle(colors.primary)
          .lineLimit(1)
      }
      GeometryReader { proxy in
        ZStack(alignment: .leading) {
          Capsule().fill(colors.track)
          Capsule()
            .fill(tint)
            .frame(width: max(value > 0 ? 4 : 0, proxy.size.width * value))
            .widgetAccentable()
        }
      }
      .frame(height: 4)
    }
  }

  /// `done` is nil for a plain bullet, else the item's state after any taps on the phone.
  private func listItemView(_ item: HomeWidgetListItem, done state: Bool?) -> some View {
    let done = state == true
    return HStack(alignment: .firstTextBaseline, spacing: 6) {
      if let isDone = state {
        Image(systemName: isDone ? "checkmark.circle.fill" : "circle")
          .font(.caption)
          .foregroundStyle(isDone ? colors.tone("success") : colors.secondary)
          .widgetAccentable()
      }
      VStack(alignment: .leading, spacing: 0) {
        Text(item.text)
          .font(small ? .caption : .footnote)
          .foregroundStyle(done ? colors.secondary : colors.primary)
          .strikethrough(done, color: colors.secondary)
          .lineLimit(1)
        if let detail = item.detail, !small {
          Text(detail)
            .font(.caption2)
            .foregroundStyle(colors.secondary)
            .lineLimit(1)
        }
      }
    }
  }
}

/// Stacks rows from the top and leaves out every row from the first one that doesn't fit whole,
/// so a widget never shows half a button. Widgets can't scroll.
private struct TopFittingStack: Layout {
  var spacing: CGFloat

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    proposal.replacingUnspecifiedDimensions()
  }

  func placeSubviews(
    in bounds: CGRect,
    proposal: ProposedViewSize,
    subviews: Subviews,
    cache: inout ()
  ) {
    var y = bounds.minY
    var overflowed = false
    for subview in subviews {
      let size = subview.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
      overflowed = overflowed || y + size.height > bounds.maxY + 0.5
      // Off the clipped bounds rather than skipped: Layout must place every subview.
      let origin = overflowed ? CGPoint(x: bounds.minX, y: bounds.maxY + 1_000) : CGPoint(x: bounds.minX, y: y)
      subview.place(
        at: origin,
        anchor: .topLeading,
        proposal: ProposedViewSize(width: bounds.width, height: size.height)
      )
      if !overflowed { y += size.height + spacing }
    }
  }
}
