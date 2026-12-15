import AppIntents
import Foundation
import WidgetKit

// MARK: - Interactive elements

enum HomeWidgetAction: Decodable, Sendable, Hashable {
  case url(URL)
  case prompt(String)
  case runTask(String)

  private enum CodingKeys: String, CodingKey { case type, url, text, scheduledTaskId }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    switch try container.decode(String.self, forKey: .type) {
    case "url":
      let raw = try container.decode(String.self, forKey: .url)
      guard raw.hasPrefix("https://"), let url = URL(string: raw) else {
        throw DecodingError.dataCorruptedError(
          forKey: .url, in: container, debugDescription: "Only https links open from a widget")
      }
      self = .url(url)
    case "prompt": self = .prompt(try container.decode(String.self, forKey: .text))
    case "runTask": self = .runTask(try container.decode(String.self, forKey: .scheduledTaskId))
    case let type:
      throw DecodingError.dataCorruptedError(
        forKey: .type, in: container, debugDescription: "Unknown action \(type)")
    }
  }
}

struct HomeWidgetButtonElement: Decodable, Sendable, Hashable {
  var label: String
  var action: HomeWidgetAction
  var tone: String?
}

struct HomeWidgetCounterElement: Decodable, Sendable, Hashable {
  var label: String
  var value: Int
  var step: Int?
  var tone: String?
}

// MARK: - Edits store

/// Taps the server has not seen yet. The app syncs them and drops them; see `readHomeWidgetEdits`.
struct HomeWidgetEdits: Codable, Sendable, Hashable {
  /// The widget's `updatedAt` when tapped. An agent rewrite changes it, which makes these stale.
  var base: String
  var items: [String: Bool]
  var counters: [String: Int]

  init(base: String) {
    self.base = base
    items = [:]
    counters = [:]
  }

  private enum CodingKeys: String, CodingKey { case base, items, counters }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    base = try container.decode(String.self, forKey: .base)
    items = (try? container.decode([String: Bool].self, forKey: .items)) ?? [:]
    counters = (try? container.decode([String: Int].self, forKey: .counters)) ?? [:]
  }

  static func itemKey(element: Int, item: Int) -> String { "\(element).\(item)" }
}

enum HomeWidgetEditStore {
  static let storageKey = "t3.widget.HomeWidget.edits"

  private static var defaults: UserDefaults? { UserDefaults(suiteName: WidgetAppGroup.suiteName) }

  static func all() -> [String: HomeWidgetEdits] {
    guard
      let raw = defaults?.string(forKey: storageKey),
      let all = try? JSONDecoder().decode([String: HomeWidgetEdits].self, from: Data(raw.utf8))
    else { return [:] }
    return all
  }

  /// The edits that still apply to this version of the widget.
  static func edits(key: String, base: String) -> HomeWidgetEdits? {
    guard let edits = all()[key], edits.base == base else { return nil }
    return edits
  }

  static func update(key: String, base: String, _ change: (inout HomeWidgetEdits) -> Void) {
    var all = all()
    var edits = all[key].flatMap { $0.base == base ? $0 : nil } ?? HomeWidgetEdits(base: base)
    change(&edits)
    all[key] = edits
    guard let data = try? JSONEncoder().encode(all) else { return }
    defaults?.set(String(decoding: data, as: UTF8.self), forKey: storageKey)
  }
}

// MARK: - Intents

/// Runs in the widget extension: checks an item off on the phone, before the app syncs it.
struct ToggleHomeWidgetItemIntent: AppIntent {
  static let title: LocalizedStringResource = "Check Off Widget Item"
  static let isDiscoverable = false

  @Parameter(title: "Widget") var key: String
  @Parameter(title: "Version") var base: String
  @Parameter(title: "Element") var element: Int
  @Parameter(title: "Item") var item: Int
  @Parameter(title: "Done") var done: Bool

  init() {}

  init(key: String, base: String, element: Int, item: Int, done: Bool) {
    self.key = key
    self.base = base
    self.element = element
    self.item = item
    self.done = done
  }

  func perform() async throws -> some IntentResult {
    HomeWidgetEditStore.update(key: key, base: base) {
      $0.items[HomeWidgetEdits.itemKey(element: element, item: item)] = done
    }
    WidgetCenter.shared.reloadTimelines(ofKind: HomeWidgetStore.kind)
    return .result()
  }
}

/// Runs in the widget extension: steps a counter from its latest value, so quick taps add up.
struct StepHomeWidgetCounterIntent: AppIntent {
  static let title: LocalizedStringResource = "Step Widget Counter"
  static let isDiscoverable = false

  @Parameter(title: "Widget") var key: String
  @Parameter(title: "Version") var base: String
  @Parameter(title: "Element") var element: Int
  @Parameter(title: "Value") var baseValue: Int
  @Parameter(title: "Change") var delta: Int

  init() {}

  init(key: String, base: String, element: Int, baseValue: Int, delta: Int) {
    self.key = key
    self.base = base
    self.element = element
    self.baseValue = baseValue
    self.delta = delta
  }

  func perform() async throws -> some IntentResult {
    HomeWidgetEditStore.update(key: key, base: base) {
      let current = $0.counters[String(element)] ?? baseValue
      $0.counters[String(element)] = current + delta
    }
    WidgetCenter.shared.reloadTimelines(ofKind: HomeWidgetStore.kind)
    return .result()
  }
}
