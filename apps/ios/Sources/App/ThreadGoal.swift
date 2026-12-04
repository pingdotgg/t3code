import Foundation

struct ThreadGoal: Equatable, Sendable {
    enum Status: String, Sendable {
        case active, paused, blocked, complete
        case usageLimited = "usage_limited"
        case budgetLimited = "budget_limited"

        var title: String {
            switch self {
            case .active: String(localized: "Goal set")
            case .paused: String(localized: "Goal paused")
            case .blocked: String(localized: "Goal blocked")
            case .usageLimited: String(localized: "Goal hit a usage limit")
            case .budgetLimited: String(localized: "Goal reached its token budget")
            case .complete: String(localized: "Goal complete")
            }
        }
    }

    enum Command: String {
        case resume = "/goal resume"
        case clear = "/goal clear"
    }

    let objective: String
    let status: Status
    private let instanceID: String?
    private let driver: String?

    init?(providerThread: JSON) {
        let goal = providerThread["goal"]
        guard let objective = goal["objective"].string, !objective.isEmpty,
              let status = goal["status"].string.flatMap(Status.init(rawValue:)) else { return nil }
        self.objective = objective
        self.status = status
        instanceID = providerThread["providerInstanceId"].string
        driver = providerThread["driver"].string
    }

    func supports(_ command: Command, whileRunning running: Bool) -> Bool {
        switch driver {
        case "codex", "opencode":
            return command == .clear || (!running && status != .active && status != .complete)
        case "claudeAgent": return command == .clear
        default: return false
        }
    }

    func canSend(thread: ThreadSummary, catalog: ProviderCatalog?, canOperate: Bool) -> Bool {
        guard canOperate, thread.archivedAt == nil, let catalog, let instanceID,
              let model = thread.modelSelection, model["instanceId"].string == instanceID,
              model["model"].string != nil,
              let provider = catalog.providers.first(where: { $0.id == instanceID }) else { return false }
        return provider.driver == driver && provider.runtimeModes.contains(thread.runtimeMode)
    }
}
