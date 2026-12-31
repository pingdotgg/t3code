import AppIntents
import Foundation

// Intents that act on an environment open the app: only its JS runtime holds the connection.

struct OpenThreadIntent: OpenIntent {
  static let title: LocalizedStringResource = "Open Thread"
  static let openAppWhenRun = true

  @Parameter(title: "Thread") var target: ThreadEntity

  func perform() async throws -> some IntentResult {
    _ = try await T3IntentDispatch.perform([
      "action": "openThread",
      "environmentId": target.environmentId,
      "threadId": target.threadId,
    ])
    return .result()
  }
}

struct SendMessageIntent: AppIntent {
  static let title: LocalizedStringResource = "Send Message to Agent"
  static let description = IntentDescription("Send a message to an agent's thread in base-layer.")
  static let openAppWhenRun = true
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Thread") var thread: ThreadEntity
  @Parameter(title: "Message", inputOptions: String.IntentInputOptions(multiline: true))
  var message: String

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$message) to \(\.$thread)")
  }

  init() {}

  init(thread: ThreadEntity, message: String) {
    self.thread = thread
    self.message = message
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let reply = try await T3IntentDispatch.perform([
      "action": "sendMessage",
      "environmentId": thread.environmentId,
      "threadId": thread.threadId,
      "text": message,
    ])
    return .result(dialog: "\(reply ?? "Sent.")")
  }
}

struct NewChatIntent: AppIntent {
  static let title: LocalizedStringResource = "Start Chat"
  static let description = IntentDescription("Start a new agent chat in a base-layer project.")
  static let openAppWhenRun = true
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Project") var project: ProjectEntity
  @Parameter(title: "Message", inputOptions: String.IntentInputOptions(multiline: true))
  var message: String

  static var parameterSummary: some ParameterSummary {
    Summary("Start a chat in \(\.$project) with \(\.$message)")
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let reply = try await T3IntentDispatch.perform([
      "action": "newChat",
      "environmentId": project.environmentId,
      "projectId": project.projectId,
      "text": message,
    ])
    return .result(dialog: "\(reply ?? "Started.")")
  }
}

struct RunScheduledTaskIntent: AppIntent {
  static let title: LocalizedStringResource = "Run Scheduled Task"
  static let description = IntentDescription("Run a base-layer scheduled task now.")
  static let openAppWhenRun = true
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Task") var task: ScheduledTaskEntity

  static var parameterSummary: some ParameterSummary {
    Summary("Run \(\.$task)")
  }

  init() {}

  init(task: ScheduledTaskEntity) {
    self.task = task
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let reply = try await T3IntentDispatch.perform([
      "action": "runScheduledTask",
      "environmentId": task.environmentId,
      "taskId": task.taskId,
    ])
    return .result(dialog: "\(reply ?? "Started.")")
  }
}

/// Answers from the catalog the app last published, so it works without opening the app.
struct CheckAgentsIntent: AppIntent {
  static let title: LocalizedStringResource = "Check Agents"
  static let description = IntentDescription("Hear what your base-layer agents are doing.")
  // The summary names threads, so it is not read out on a locked device.
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  func perform() async throws -> some IntentResult & ProvidesDialog & ReturnsValue<String> {
    let catalog = T3IntentCatalog.load()
    let summary = Self.summary(catalog.agents, updatedAt: catalog.updatedAt)
    return .result(value: summary, dialog: "\(summary)")
  }

  static func summary(_ agents: T3IntentCatalog.Agents, updatedAt: String?) -> String {
    var parts: [String] = []
    if !agents.needYou.isEmpty {
      parts.append("\(agents.needYou.count) need you: \(agents.needYou.joined(separator: ", "))")
    }
    if agents.running > 0 { parts.append("\(agents.running) running") }
    if agents.failed > 0 { parts.append("\(agents.failed) failed") }
    var text = parts.isEmpty ? "No agents are running." : parts.joined(separator: ". ") + "."
    // The app republishes only on change, so this is when the status last changed while it ran.
    if let updatedAt, let date = ISO8601DateFormatter.t3.date(from: updatedAt),
      Date().timeIntervalSince(date) > 600
    {
      let day: Date.FormatStyle.DateStyle = Calendar.current.isDateInToday(date) ? .omitted : .abbreviated
      text += " As of \(date.formatted(date: day, time: .shortened))."
    }
    return text
  }
}

extension ISO8601DateFormatter {
  nonisolated(unsafe) static let t3: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
}
