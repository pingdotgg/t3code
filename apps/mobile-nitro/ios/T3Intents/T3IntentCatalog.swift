import Foundation

/// What JS publishes for intent pickers (`setIntentCatalog`). Read by the app and its extensions.
nonisolated struct T3IntentCatalog: Codable, Sendable {
  struct Thread: Codable, Sendable {
    var environmentId: String
    var threadId: String
    var title: String
    var projectTitle: String?
    var environmentLabel: String
  }

  struct Project: Codable, Sendable {
    var environmentId: String
    var projectId: String
    var title: String
    var environmentLabel: String
  }

  struct ScheduledTask: Codable, Sendable {
    var environmentId: String
    var taskId: String
    var title: String
    var environmentLabel: String
  }

  /// Agent status across environments, computed by the app from its thread list.
  struct Agents: Codable, Sendable {
    var needYou: [String] = []
    var running: Int = 0
    var failed: Int = 0
  }

  var updatedAt: String?
  var agents = Agents()
  var threads: [Thread] = []
  var projects: [Project] = []
  var scheduledTasks: [ScheduledTask] = []

  static let appGroup = "group.com.t3tools.nitrotrial"
  static let storageKey = "t3.intents.catalog"

  static func load() -> T3IntentCatalog {
    guard
      let raw = UserDefaults(suiteName: appGroup)?.string(forKey: storageKey),
      let data = raw.data(using: .utf8),
      let catalog = try? JSONDecoder().decode(T3IntentCatalog.self, from: data)
    else { return T3IntentCatalog() }
    return catalog
  }
}

/// Entity ids join the environment and the record, which are unique only per environment.
nonisolated enum T3EntityID {
  static func make(_ environmentId: String, _ recordId: String) -> String {
    "\(environmentId)\u{1F}\(recordId)"
  }

  static func split(_ id: String) -> (environmentId: String, recordId: String)? {
    let parts = id.split(separator: "\u{1F}", maxSplits: 1).map(String.init)
    return parts.count == 2 ? (parts[0], parts[1]) : nil
  }

  /// Saved shortcuts keep ids the catalog may no longer list (an older thread, or an environment
  /// that is offline); they still resolve, and the app reports a record that is gone.
  static func resolve<Entity: Identifiable>(
    _ identifiers: [String],
    known: [Entity],
    fallback: (String, String) -> Entity
  ) -> [Entity] where Entity.ID == String {
    let byId = Dictionary(known.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return identifiers.compactMap { id in
      if let entity = byId[id] { return entity }
      return split(id).map { fallback($0.environmentId, $0.recordId) }
    }
  }
}

nonisolated func t3Matches(_ query: String, _ fields: String?...) -> Bool {
  let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
  if needle.isEmpty { return true }
  return fields.contains { $0?.localizedCaseInsensitiveContains(needle) == true }
}
