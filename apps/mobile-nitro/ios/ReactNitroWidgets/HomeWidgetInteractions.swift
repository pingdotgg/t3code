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
/// Each records the item text or counter label it was made on, so it applies only while that matches.
struct HomeWidgetEdits: Codable, Sendable, Hashable {
  struct Item: Codable, Sendable, Hashable {
    var text: String
    var done: Bool
  }

  struct Counter: Codable, Sendable, Hashable {
    var label: String
    var value: Int
  }

  /// Bumped on every tap, so the app's removal skips an entry tapped again while it synced.
  var rev = 0
  var items: [String: Item] = [:]
  var counters: [String: Counter] = [:]

  func done(element: Int, item: Int, text: String) -> Bool? {
    items["\(element).\(item)"].flatMap { $0.text == text ? $0.done : nil }
  }

  func value(element: Int, label: String) -> Int? {
    counters[String(element)].flatMap { $0.label == label ? $0.value : nil }
  }
}

enum HomeWidgetEditStore {
  /// One key per widget, so a write here never rewrites another widget's taps the app is syncing.
  static let storagePrefix = "t3.widget.HomeWidget.edits."

  private static var defaults: UserDefaults? { UserDefaults(suiteName: WidgetAppGroup.suiteName) }

  static func edits(key: String) -> HomeWidgetEdits? {
    guard let raw = defaults?.string(forKey: storagePrefix + key) else { return nil }
    return try? JSONDecoder().decode(HomeWidgetEdits.self, from: Data(raw.utf8))
  }

  static func update(key: String, _ change: (inout HomeWidgetEdits) -> Void) {
    var edits = edits(key: key) ?? HomeWidgetEdits()
    edits.rev += 1
    change(&edits)
    guard let data = try? JSONEncoder().encode(edits) else { return }
    defaults?.set(String(decoding: data, as: UTF8.self), forKey: storagePrefix + key)
  }
}

// MARK: - Intents

/// Runs in the widget extension: checks an item off on the phone, before the app syncs it.
struct ToggleHomeWidgetItemIntent: AppIntent {
  static let title: LocalizedStringResource = "Check Off Widget Item"
  static let isDiscoverable = false

  @Parameter(title: "Widget") var key: String
  @Parameter(title: "Element") var element: Int
  @Parameter(title: "Item") var item: Int
  @Parameter(title: "Text") var text: String
  @Parameter(title: "Done") var done: Bool

  init() {}

  init(key: String, element: Int, item: Int, text: String, done: Bool) {
    self.key = key
    self.element = element
    self.item = item
    self.text = text
    self.done = done
  }

  func perform() async throws -> some IntentResult {
    HomeWidgetEditStore.update(key: key) {
      // A second tap before the widget redraws carries the same value; flip the pending one.
      let pending = $0.done(element: element, item: item, text: text)
      $0.items["\(element).\(item)"] = .init(text: text, done: pending.map { !$0 } ?? done)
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
  @Parameter(title: "Element") var element: Int
  @Parameter(title: "Label") var label: String
  @Parameter(title: "Value") var baseValue: Int
  @Parameter(title: "Change") var delta: Int

  init() {}

  init(key: String, element: Int, label: String, baseValue: Int, delta: Int) {
    self.key = key
    self.element = element
    self.label = label
    self.baseValue = baseValue
    self.delta = delta
  }

  func perform() async throws -> some IntentResult {
    HomeWidgetEditStore.update(key: key) {
      // The server keeps counters within JavaScript's safe integers.
      let limit = 9_007_199_254_740_991
      let current = $0.value(element: element, label: label) ?? baseValue
      $0.counters[String(element)] = .init(
        label: label, value: max(-limit, min(limit, current + delta)))
    }
    WidgetCenter.shared.reloadTimelines(ofKind: HomeWidgetStore.kind)
    return .result()
  }
}
