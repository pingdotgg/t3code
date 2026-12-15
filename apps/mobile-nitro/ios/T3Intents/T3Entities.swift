import AppIntents
import Foundation

nonisolated struct ThreadEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Thread"
  static let defaultQuery = ThreadEntityQuery()

  let id: String
  let environmentId: String
  let threadId: String
  let title: String
  let detail: String

  init(_ thread: T3IntentCatalog.Thread) {
    id = T3EntityID.make(thread.environmentId, thread.threadId)
    environmentId = thread.environmentId
    threadId = thread.threadId
    detail = [thread.projectTitle, thread.environmentLabel].compactMap { $0 }.joined(separator: " · ")
    title = thread.title
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(title)", subtitle: "\(detail)")
  }
}

nonisolated struct ThreadEntityQuery: EntityStringQuery {
  private func all() -> [ThreadEntity] { T3IntentCatalog.load().threads.map(ThreadEntity.init) }

  /// The catalog holds only recent threads; a saved shortcut's older thread still resolves, and
  /// the app reports it if it no longer exists.
  func entities(for identifiers: [ThreadEntity.ID]) async throws -> [ThreadEntity] {
    let known = Dictionary(all().map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return identifiers.compactMap { id in
      if let entity = known[id] { return entity }
      let parts = id.split(separator: "\u{1F}", maxSplits: 1).map(String.init)
      guard parts.count == 2 else { return nil }
      return ThreadEntity(
        T3IntentCatalog.Thread(
          environmentId: parts[0], threadId: parts[1], title: "Thread", environmentLabel: ""))
    }
  }

  func entities(matching string: String) async throws -> [ThreadEntity] {
    all().filter { t3Matches(string, $0.title, $0.detail) }
  }

  func suggestedEntities() async throws -> [ThreadEntity] { all() }
}

@available(iOS 18.0, *)
extension ThreadEntity: IndexedEntity {}

nonisolated struct ProjectEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Project"
  static let defaultQuery = ProjectEntityQuery()

  let id: String
  let environmentId: String
  let projectId: String
  let title: String
  let environmentLabel: String

  init(_ project: T3IntentCatalog.Project) {
    id = T3EntityID.make(project.environmentId, project.projectId)
    environmentId = project.environmentId
    projectId = project.projectId
    title = project.title
    environmentLabel = project.environmentLabel
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(title)", subtitle: "\(environmentLabel)")
  }
}

nonisolated struct ProjectEntityQuery: EntityStringQuery {
  private func all() -> [ProjectEntity] { T3IntentCatalog.load().projects.map(ProjectEntity.init) }

  func entities(for identifiers: [ProjectEntity.ID]) async throws -> [ProjectEntity] {
    all().filter { identifiers.contains($0.id) }
  }

  func entities(matching string: String) async throws -> [ProjectEntity] {
    all().filter { t3Matches(string, $0.title, $0.environmentLabel) }
  }

  func suggestedEntities() async throws -> [ProjectEntity] { all() }
}

nonisolated struct ScheduledTaskEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Scheduled Task"
  static let defaultQuery = ScheduledTaskEntityQuery()

  let id: String
  let environmentId: String
  let taskId: String
  let title: String
  let environmentLabel: String

  init(_ task: T3IntentCatalog.ScheduledTask) {
    id = T3EntityID.make(task.environmentId, task.taskId)
    environmentId = task.environmentId
    taskId = task.taskId
    title = task.title
    environmentLabel = task.environmentLabel
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(title)", subtitle: "\(environmentLabel)")
  }
}

nonisolated struct ScheduledTaskEntityQuery: EntityStringQuery {
  private func all() -> [ScheduledTaskEntity] {
    T3IntentCatalog.load().scheduledTasks.map(ScheduledTaskEntity.init)
  }

  func entities(for identifiers: [ScheduledTaskEntity.ID]) async throws -> [ScheduledTaskEntity] {
    all().filter { identifiers.contains($0.id) }
  }

  func entities(matching string: String) async throws -> [ScheduledTaskEntity] {
    all().filter { t3Matches(string, $0.title, $0.environmentLabel) }
  }

  func suggestedEntities() async throws -> [ScheduledTaskEntity] { all() }
}
