import Foundation

struct ChatSelection: Codable, Equatable, Sendable {
    var instanceId: String
    var model: String
    var runtimeMode = "approval-required"
    var interactionMode = "default"
    var options: [String: JSON] = [:]

    var modelSelection: JSON {
        var value: JSON = ["instanceId": .string(instanceId), "model": .string(model)]
        if !options.isEmpty {
            value["options"] = .array(options.keys.sorted().map {
                ["id": .string($0), "value": options[$0] ?? .null]
            })
        }
        return value
    }
}

struct ChatOptionChoice: Equatable, Sendable {
    let name: String
    let value: JSON
}

struct ChatOption: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let choices: [ChatOptionChoice]
    let defaultValue: JSON?
}

struct ChatModel: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let options: [ChatOption]
    var isDefault = false

    func supports(_ id: String, value: JSON) -> Bool {
        options.first { $0.id == id }?.choices.contains { $0.value == value } == true
    }
}

struct ChatProvider: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let models: [ChatModel]
    let runtimeModes: [String]
    let supportsPlan: Bool
    var supportsRollback: Bool?
    var machineCommands: JSON = [:]
    var driver: String? { machineCommands["driver"].string }
    var status: String?
    var checkingModels = false

    func allowsLaunch(_ selection: ChatSelection) -> Bool {
        guard id == selection.instanceId, status != "error",
              let model = models.first(where: { $0.id == selection.model }),
              runtimeModes.contains(selection.runtimeMode),
              selection.interactionMode == "default" || (supportsPlan && selection.interactionMode == "plan")
        else { return false }
        return selection.options.allSatisfy { model.supports($0.key, value: $0.value) }
    }
}

struct ProviderCatalog: Equatable, Sendable {
    private static let modes = ["approval-required", "auto-accept-edits", "auto", "full-access"]
    private static let names = ["claudeAgent": "Claude", "codex": "Codex", "opencode": "OpenCode",
                                "cursor": "Grok Build", "muse": "Muse Code", "fx": "fx"]

    let synchronizedSocketID: Int?
    private(set) var providers: [ChatProvider]
    private let available: [ChatProvider]
    private let disabled: Set<String>
    private var preferredModel: JSON
    private var requestedProjectModel: JSON?
    private var preferredMode: String
    let overrides: [String: JSON]
    let addProjectBaseDirectory: String?
    let newProjectsRoot: String?
    let scratchWorkspaceRoot: String?
    let projectSettingsFolded: Bool
    let guestSharingEnabled: Bool
    let maxFileUploadBytes: Int?
    let supportsTriage: Bool
    let supportsGuardedTriage: Bool
    let supportsGuardedReplies: Bool
    let supportsCommandOutput: Bool
    let supportsRootBranchCheck: Bool
    let supportsProjectFromScratch: Bool
    let supportsForceStop: Bool
    let supportsIssueLinkedThreads: Bool
    let supportsFreshContext: Bool
    let supportsHandoff: Bool
    let supportsPeerLinkPairingCodes: Bool
    let secretSources: [SecretSource]
    let hiddenThreadTags: Set<String>
    let snoozePresets: [JSON]?
    let supportsThreadAutoSettle: Bool
    let favorites: [JSON]
    private let workspaceMode: String?
    private let useRemoteBase: Bool

    init(config: JSON = [:], synchronizedSocketID: Int? = nil) {
        self.synchronizedSocketID = synchronizedSocketID
        let settings = config["settings"]
        let limits = config["managedPolicy"]["limits"]
        guestSharingEnabled = settings["guestSharingEnabled"].bool == true && limits["connect"].bool != false
        let capabilities = config["environment"]["capabilities"]
        maxFileUploadBytes = capabilities["fileAttachments"]["maxUploadBytes"].int
        supportsTriage = capabilities["triage"].bool == true
        supportsGuardedTriage = capabilities["threadTriagePrecondition"].bool == true
        supportsGuardedReplies = capabilities["messageDispatchPrecondition"].bool == true &&
            capabilities["messageCheckoutPrecondition"].bool == true
        supportsCommandOutput = capabilities["commandOutputStreaming"].bool == true
        supportsRootBranchCheck = capabilities["rootBranchPrecondition"].bool == true
        supportsProjectFromScratch = capabilities["threadProjectFromScratch"].bool == true
        supportsForceStop = capabilities["threadForceStop"].bool == true
        supportsIssueLinkedThreads = capabilities["issueLinkedThreads"].bool == true
        supportsFreshContext = capabilities["freshContext"].bool == true
        hiddenThreadTags = SidebarTags.hiddenTags(settings: settings)
        snoozePresets = settings["snoozePresets"].array
        supportsThreadAutoSettle = capabilities["threadAutoSettleOptOut"].bool == true
        supportsHandoff = capabilities["peerLinks"].bool == true &&
            settings["linkedEnvironmentsEnabled"].bool == true
        supportsPeerLinkPairingCodes = capabilities["peerLinkPairingCodes"].bool == true
        secretSources = SecretSource.configured(in: config)
        favorites = settings["favorites"].array ?? []
        let drivers = limits["providers"]["allowedDrivers"].array?.compactMap(\.string)
        let ceiling = limits["maxRuntimeMode"].string.flatMap { Self.modes.firstIndex(of: $0) }
        let modes = Array(Self.modes.prefix(ceiling.map { $0 + 1 } ?? Self.modes.count))
        preferredModel = settings["defaultModelSelection"]
        preferredMode = settings["defaultRuntimeMode"].string ?? "approval-required"
        overrides = settings["projectSettingsOverrides"].object ?? [:]
        workspaceMode = settings["defaultThreadEnvMode"].string
        useRemoteBase = settings["newWorktreesStartFromOrigin"].bool ?? true
        addProjectBaseDirectory = settings["addProjectBaseDirectory"].string
        newProjectsRoot = config["newProjectsRoot"].string
        scratchWorkspaceRoot = config["scratchWorkspaceRoot"].string
        projectSettingsFolded = settings["projectSettingsFolded"].bool == true
        let snapshots = config["providers"].array ?? []
        let disabledIDs = Set(snapshots.compactMap { provider -> String? in
            guard let id = provider["instanceId"].string else { return nil }
            let instance = settings["providerInstances"][id]
            return provider["enabled"].bool == false || instance["enabled"].bool == false ||
                instance["config"]["enabled"].bool == false ? id : nil
        })
        disabled = disabledIDs
        available = snapshots.compactMap { provider in
            guard let id = provider["instanceId"].string,
                  provider["installed"].bool != false,
                  provider["auth"]["status"].string != "unauthenticated",
                  provider["availability"].string != "unavailable",
                  drivers?.contains(provider["driver"].string ?? "") != false else { return nil }
            let preferences = settings["providerModelPreferences"][id]
            let hidden = Set((preferences["hiddenModels"].array ?? []).compactMap(\.string))
            let order = (preferences["modelOrder"].array ?? []).compactMap(\.string)
            let inventory = provider["models"].array ?? []
            // As in ProviderRegistry, even an ACP agent with no session features reports
            // nativeSessions after discovery. Before then the host can mix a placeholder with cached models.
            let checkingModels = provider["driver"] == "acpRegistry" && provider["status"] == "ready" &&
                provider["nativeSessions"].object == nil && inventory.contains {
                    $0["slug"] == "default" && $0["isDefault"] == true && $0["isCustom"] != true
                }
            var models = inventory.compactMap { raw -> ChatModel? in
                guard let slug = raw["slug"].string,
                      !hidden.contains(slug) || raw["isCustom"].bool == true else { return nil }
                let descriptors = raw["capabilities"]["optionDescriptors"].array ?? []
                return ChatModel(id: slug, name: raw["name"].string ?? slug,
                                 options: descriptors.compactMap(ChatOption.init),
                                 isDefault: raw["isDefault"].bool == true)
            }
            if !order.isEmpty {
                let rank = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: min)
                models.sort { rank[$0.id, default: .max] < rank[$1.id, default: .max] }
            }
            let supported = provider["supportedRuntimeModes"].array?.compactMap(\.string)
            let allowed = modes.filter { supported?.contains($0) != false }
            guard !models.isEmpty, !allowed.isEmpty else { return nil }
            let label = provider["displayName"].string ?? settings["providerInstances"][id]["displayName"].string
            return ChatProvider(
                id: id, name: label ?? Self.names[id] ?? id.replacingOccurrences(of: "-", with: " ").capitalized,
                models: models, runtimeModes: allowed,
                supportsPlan: provider["showInteractionModeToggle"].bool == true,
                supportsRollback: provider["supportsConversationRollback"].bool,
                machineCommands: ["slashCommands": provider["slashCommands"], "skills": provider["skills"],
                                  "driver": provider["driver"]],
                status: provider["status"].string, checkingModels: checkingModels
            )
        }
        providers = disabledIDs.isEmpty ? available : available.filter { !disabledIDs.contains($0.id) }
    }

    func forProject(_ projectID: String) -> Self {
        forProject(projectID, legacyModel: nil)
    }

    func forProject(_ project: Project) -> Self {
        forProject(project.id, legacyModel: projectSettingsFolded ? nil : project.defaultModelSelection)
    }

    private func forProject(_ id: String, legacyModel: JSON?) -> Self {
        let overrides = overrides[id] ?? .null
        var result = self
        result.preferredMode = overrides["defaultRuntimeMode"].string ?? preferredMode
        if let instances = overrides["providerInstances"].object {
            result.providers = available.filter { instances[$0.id]?["enabled"].bool ?? !disabled.contains($0.id) }
        }
        if let model = overrides.object?["defaultModelSelection"] ?? legacyModel {
            result.requestedProjectModel = model
            let instance = model["instanceId"].string ?? model["provider"].string
            let provider = result.providers.first { $0.id == instance }
            if model == .null || provider?.checkingModels == true ||
                provider?.models.contains(where: { $0.id == model["model"].string }) == true {
                result.preferredModel = model
            }
        }
        return result
    }

    var defaultSelection: ChatSelection? { selection(modelSelection: nil) }

    var checkingDefault: (instanceId: String, model: String?)? {
        let requested = requestedProjectModel ?? preferredModel
        let id = requested["instanceId"].string ?? requested["provider"].string ?? providers.first?.id
        guard let provider = providers.first(where: { $0.id == id }), provider.checkingModels else { return nil }
        return (provider.id, requested["model"].string)
    }

    // A picker can suggest a fallback. A first message needs confirmation before switching accounts or models.
    func matchesConfiguredModel(_ choice: ChatSelection) -> Bool {
        let requested = requestedProjectModel ?? preferredModel
        guard requested.object != nil else { return true }
        return (requested["instanceId"].string ?? requested["provider"].string) == choice.instanceId &&
            requested["model"].string == choice.model
    }

    func prefersWorktree(for project: Project) -> Bool {
        guard !project.isScratch(root: scratchWorkspaceRoot) else { return false }
        let legacy = projectSettingsFolded ? nil : project.raw["defaultThreadEnvMode"].string
        return (overrides[project.id]?["defaultThreadEnvMode"].string ?? legacy ?? workspaceMode) == "worktree"
    }

    func worktreeBase(project: Project, refs: JSON) -> JSON {
        let tracksFolders = project.raw["trackedFolders"].array?.isEmpty == false
        guard refs["isRepo"].bool == true || tracksFolders else { return ["type": "root"] }
        let branches = refs["refs"].array ?? []
        let base = branches.first { $0["isDefault"].bool == true } ?? branches.first { $0["current"].bool == true }
        let remote = overrides[project.id]?["newWorktreesStartFromOrigin"].bool ?? useRemoteBase
        return ["type": "worktree", "baseRef": .string(base?["name"].string ?? "HEAD"),
                "startFromOrigin": .bool(remote && refs["hasPrimaryRemote"].bool == true)]
    }

    func selection(modelSelection: JSON?, runtimeMode: String? = nil,
                   interactionMode: String? = nil) -> ChatSelection? {
        let supplied = modelSelection.flatMap { $0.object == nil ? nil : $0 }
        var raw = supplied ?? preferredModel
        let id = raw["instanceId"].string ?? raw["provider"].string
        var provider = providers.first { $0.id == id }
        // A stale catalog must never move an existing thread to a different account or model.
        if supplied == nil, provider?.models.contains(where: { $0.id == raw["model"].string }) != true {
            provider = provider ?? providers.first
            guard let fallback = provider?.models.first(where: \.isDefault) ?? provider?.models.first else { return nil }
            raw = ["model": .string(fallback.id)]
        }
        if supplied == nil, provider?.checkingModels == true { return nil }
        guard let instance = provider?.id ?? id, let slug = raw["model"].string else { return nil }
        let requested = runtimeMode ?? preferredMode
        let mode = provider?.runtimeModes.contains(requested) == false ? "approval-required" : requested
        let plan = interactionMode == "plan" && provider?.supportsPlan != false
        var options = raw["options"].object ?? [:]
        for item in raw["options"].array ?? [] {
            if let key = item["id"].string { options[key] = item["value"] }
        }
        return ChatSelection(instanceId: instance, model: slug, runtimeMode: mode,
                             interactionMode: plan ? "plan" : "default", options: options)
    }
}

private extension ChatOption {
    init?(_ descriptor: JSON) {
        guard let id = descriptor["id"].string else { return nil }
        let name = descriptor["label"].string ?? id
        if descriptor["type"].string == "boolean" {
            self.init(id: id, name: name,
                      choices: [.init(name: String(localized: "Off"), value: false),
                                .init(name: String(localized: "On"), value: true)],
                      defaultValue: descriptor["currentValue"].bool.map(JSON.bool))
            return
        }
        let options = descriptor["options"].array ?? []
        let choices = options.compactMap { value -> ChatOptionChoice? in
            guard let key = value["id"].string else { return nil }
            return ChatOptionChoice(name: value["label"].string ?? key, value: .string(key))
        }
        guard !choices.isEmpty else { return nil }
        let fallback = options.first { $0["isDefault"].bool == true }?["id"].string
        self.init(id: id, name: name, choices: choices,
                  defaultValue: (descriptor["currentValue"].string ?? fallback).map(JSON.string))
    }
}
