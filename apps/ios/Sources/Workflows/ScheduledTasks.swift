import Foundation

struct ScheduleDraft: Equatable {
    let original: JSON?
    private let originalSelection: ChatSelection?
    var title: String
    var prompt: String
    var projectID: String
    var selection: ChatSelection?
    var schedule: JSON
    var enabled: Bool
    var workspace: JSON
    var threadMode: String
    var destinationID: String?

    init(task: JSON?, project: Project?, catalog: ProviderCatalog?) {
        original = task
        title = task?["title"].string ?? ""
        prompt = task?["prompt"].string ?? ""
        projectID = task?["projectId"].string ?? project?.id ?? ""
        enabled = task?["enabled"].bool ?? true
        schedule = task?["schedule"] ?? ["type": "fixed_time", "timeOfDay": "09:00"]
        workspace = task?["workspaceStrategy"] ?? ["type": "worktree", "baseRef": "HEAD", "startFromOrigin": false]
        destinationID = task?["threadId"].string
        threadMode = task?["threadMode"].string ?? (task?["threadId"].string == nil ? "new_thread" : "continue")
        if let task {
            // Keep the saved model even when the current catalog no longer lists its provider.
            selection = ProviderCatalog().selection(modelSelection: task["modelSelection"],
                                                    runtimeMode: task["runtimeMode"].string,
                                                    interactionMode: task["interactionMode"].string)
        } else {
            selection = Self.defaultModel(project: project, catalog: catalog)
        }
        originalSelection = selection
    }

    static func defaultModel(project: Project?, catalog: ProviderCatalog?) -> ChatSelection? {
        guard let project, let catalog else { return nil }
        return catalog.forProject(project).defaultSelection
    }

    var bound: Bool { destinationID != nil }

    static func canRunNow(_ task: JSON) -> Bool {
        task["schedule"]["type"] != "webhook" && task["blockedByPolicy"] == .null && task["lastRunStatus"] != "running"
    }

    func canReplace(_ current: JSON?) -> Bool {
        guard let original else { return current == nil }
        guard let current else { return false }
        let fields = ["id", "createdAt", "title", "prompt", "projectId", "workspaceStrategy", "schedule",
                      "modelSelection", "runtimeMode", "interactionMode", "threadMode", "enabled"]
        guard fields.allSatisfy({ original[$0] == current[$0] }) else { return false }
        if original["threadId"] == current["threadId"] { return true }
        // A first run can bind its new thread while someone edits the prompt or schedule.
        return original["threadId"] == .null && !bound && threadMode == original["threadMode"].string && threadMode != "new_thread" &&
            projectID == original["projectId"].string && workspace == original["workspaceStrategy"] && selection == originalSelection
    }

    static func interval(_ text: String, locale: Locale = .current) -> Int? {
        let normalized = text.replacingOccurrences(of: locale.decimalSeparator ?? ".", with: ".")
        guard let minutes = Double(normalized), minutes >= 1 else { return nil }
        let milliseconds = (minutes * 60_000).rounded()
        guard milliseconds <= 9_007_199_254_740_991 else { return nil }
        return Int(milliseconds)
    }

    mutating func chooseDestination(_ id: String?) {
        if bound && id == nil && workspace["type"] == "root" {
            workspace = ["type": "worktree", "baseRef": "HEAD", "startFromOrigin": false]
        }
        destinationID = id
    }

    func payload() -> JSON? {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let prompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, !prompt.isEmpty, !projectID.isEmpty, let selection else { return nil }
        var value: JSON = [
            "title": .string(title), "prompt": .string(prompt), "projectId": .string(projectID),
            "enabled": .bool(enabled), "schedule": schedule, "threadMode": .string(threadMode),
            "workspaceStrategy": workspace, "modelSelection": selection.modelSelection,
            "runtimeMode": .string(selection.runtimeMode), "interactionMode": .string(selection.interactionMode),
            "creationSource": original?["creationSource"] ?? "mobile"
        ]
        if schedule["type"] == "webhook" {
            value["schedule"] = WebhookSchedule.payload(schedule, previous: original?["schedule"])
        }
        if let original {
            value["id"] = original["id"]
            value["requireExisting"] = true
            if originalSelection?.modelSelection == selection.modelSelection {
                value["modelSelection"] = original["modelSelection"]
            }
        }
        // Omitting an unchanged destination keeps a thread bound by the first run during editing.
        if destinationID != original?["threadId"].string {
            if let destinationID { value["threadId"] = .string(destinationID) }
            else { value["unbindThread"] = true }
        }
        return value
    }

    static func description(_ schedule: JSON, zone: String?) -> String {
        switch schedule["type"] {
        case "once":
            return schedule["runAt"].workspaceDate?.formatted(date: .abbreviated, time: .shortened) ?? ""
        case "interval":
            let milliseconds = schedule["everyMs"].int ?? 0
            let duration = Duration.milliseconds(milliseconds).formatted(.units(allowed: [.hours, .minutes, .seconds]))
            return String(localized: "Every \(duration)")
        case "fixed_time":
            let days = schedule["weekdays"].array?.compactMap(\.int) ?? []
            let summary = days.isEmpty || days.count == 7 ? String(localized: "Daily") :
                days.compactMap { Calendar.current.shortWeekdaySymbols.indices.contains($0) ? Calendar.current.shortWeekdaySymbols[$0] : nil }.joined(separator: ", ")
            return [summary, schedule["timeOfDay"].string, zone].compactMap { $0 }.joined(separator: " · ")
        case "webhook": return String(localized: "On webhook")
        default: return schedule["type"].string ?? ""
        }
    }
}
