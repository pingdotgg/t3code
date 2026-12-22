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
    var injected: Set<String> = []
    var fallback: JSON?

    var selectable: [ChatOptionChoice] {
        injected.isEmpty ? choices : choices.filter { !injected.contains($0.value.string ?? "") }
    }

    var promptLabel: String {
        choices.first { $0.value == "ultrathink" }?.name ?? "Ultrathink"
    }
}

enum PromptEffort: Equatable {
    case ordinary, prefix(Int), body

    // Scan once per edit. JavaScript word boundaries count only ASCII letters, digits and underscores.
    private static let keyword = Array("ultrathink".utf8)

    init(_ text: String) {
        var matched = 0
        var leading = true
        var command = false
        let word = Self.keyword
        for byte in text.utf8 {
            let lower = byte | 0x20
            if (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(lower) ||
                (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) || byte == UInt8(ascii: "_") {
                matched = matched < word.count && lower == word[matched] ? matched + 1 : word.count + 1
                continue
            }
            if matched == word.count {
                guard leading, byte == UInt8(ascii: ":") else { self = .body; return }
                command = true
            }
            leading = false
            matched = 0
        }
        guard matched != word.count else { self = .body; return }
        guard command else { self = .ordinary; return }
        // JavaScript includes the byte order mark in whitespace and excludes NEXT LINE.
        let whitespace = text.unicodeScalars.dropFirst(word.count + 1).prefix {
            $0.value == 0xfeff || $0.value != 0x85 && $0.properties.isWhitespace
        }
        self = .prefix(word.count + 1 + whitespace.count)
    }

    static var warning: String { String(localized: "Remove “ultrathink” from the message to change this option.") }
}

struct ChatModel: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let options: [ChatOption]
    var isDefault = false

    var promptOption: ChatOption? {
        guard let first = options.first(where: { $0.choices.first?.value.string != nil }), !first.injected.isEmpty else { return nil }
        return first
    }

    // A saved prompt-only choice is not a permanent model setting. Keep unrelated options intact.
    func resolvingPromptOptions(_ choice: ChatSelection, includeDefaults: Bool = false) -> ChatSelection {
        guard options.contains(where: { !$0.injected.isEmpty }) else { return choice }
        var result = choice
        // A host can move the old Ultracode level to its own switch.
        if result.options["effort"] == "ultracode",
           options.contains(where: { $0.id == "ultracode" && $0.choices.first?.value.bool != nil }) {
            result.options["effort"] = "xhigh"
            if result.options["ultracode"] == nil { result.options["ultracode"] = true }
        }
        for option in options {
            if !option.injected.isEmpty, let value = result.options[option.id]?.string,
               option.injected.contains(value.trimmingCharacters(in: .whitespacesAndNewlines)) {
                result.options[option.id] = option.fallback
            }
            if includeDefaults, result.options[option.id] == nil {
                result.options[option.id] = option.id == "fastMode" ? false : option.defaultValue
            }
        }
        return result
    }

    func supports(_ id: String, value: JSON) -> Bool {
        options.first { $0.id == id }?.choices.contains { $0.value == value } == true
    }
}

struct ChatProvider: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let models: [ChatModel]
    let supportedRuntimeModes: [String]
    let runtimeModes: [String]
    let supportsPlan: Bool
    var supportsRollback: Bool?
    var machineCommands: JSON = [:]
    var driver: String? { machineCommands["driver"].string }
    var status: String?
    var checkingModels = false
    var favoriteAliases: [String: String] = [:]
    var hiddenModelNames: [String: String] = [:]

    // Earlier mobile versions saved aliases. Resolve against the original inventory before
    // hiding or reordering rows. An exact slug wins, then the first model claiming the alias.
    static func favoriteAliases(in inventory: [JSON]) -> [String: String] {
        var aliases: [String: String] = [:]
        for model in inventory {
            guard let slug = model["slug"].string, let names = model["aliases"].array else { continue }
            for name in names.compactMap(\.string) where aliases[name] == nil { aliases[name] = slug }
        }
        if !aliases.isEmpty {
            for model in inventory {
                if let slug = model["slug"].string { aliases[slug] = nil }
            }
        }
        return aliases
    }

    func allowsLaunch(_ selection: ChatSelection) -> Bool {
        guard id == selection.instanceId, status != "error",
              let model = models.first(where: { $0.id == selection.model }),
              runtimeModes.contains(selection.runtimeMode),
              selection.interactionMode == "default" || (supportsPlan && selection.interactionMode == "plan")
        else { return false }
        return selection.options.allSatisfy { model.supports($0.key, value: $0.value) }
    }
}

// A saved selection can outlive its picker row, including a hidden model or an old alias.
private struct InstanceAccess: Equatable, Sendable {
    let driver: String?
    let blockedByPolicy: Bool
    let enabled: Bool
    let requiredModels: Set<String>?

    init(instance: JSON, provider: JSON = .null, allowedDrivers: [String]?, fallbackEnabled: Bool = true) {
        let driver = provider["driver"].string ?? instance["driver"].string
        self.driver = driver
        blockedByPolicy = driver.map { allowedDrivers?.contains($0) == false } ?? false
        let top = instance["enabled"].bool
        let nested = instance["config"]["enabled"].bool
        // Match resolveProviderInstanceEnabled for configured instances.
        let defaultEnabled = instance["driver"].string.map {
            !["cursor", "fx", "kiro", "muse", "pi", "opencode", "antigravity"].contains($0)
        } ?? fallbackEnabled
        enabled = top != false && nested != false && (top ?? nested ?? defaultEnabled)

        // Only Antigravity requires a live inventory match, including aliases hidden from the picker.
        if driver == "antigravity" {
            let usable = provider["installed"].bool != false && provider["auth"]["status"] != "unauthenticated" &&
                provider["availability"] != "unavailable"
            requiredModels = usable ? Set((provider["models"].array ?? []).flatMap {
                ([$0["slug"]] + ($0["aliases"].array ?? [])).compactMap(\.string)
            }) : []
        } else {
            requiredModels = nil
        }
    }

    func isEnabled(override: Bool?) -> Bool {
        driver != "grok" && (override ?? enabled)
    }
}

struct ProviderCatalog: Equatable, Sendable {
    private static let modes = ["approval-required", "auto-accept-edits", "auto", "full-access"]
    private static let names = ["claudeAgent": "Claude", "codex": "Codex", "opencode": "OpenCode",
                                "cursor": "Grok Build", "muse": "Muse Code", "fx": "fx"]

    let synchronizedSocketID: Int?
    private(set) var providers: [ChatProvider]
    private let available: [ChatProvider]
    private let access: [String: InstanceAccess]
    private var projectInstances: [String: JSON] = [:]
    private let allDriversBlocked: Bool
    private let modeCeiling: Int?
    private var preferredModel: JSON
    private var requestedProjectModel: JSON?
    private var preferredMode: String
    let overrides: [String: JSON]
    private let defaultProjectScripts: [JSON]
    private let projectScriptOverrides: [String: JSON]
    let addProjectBaseDirectory: String?
    let newProjectsRoot: String?
    let offeredSourceControlProviders: [String: Bool]
    let scratchWorkspaceRoot: String?
    let projectSettingsFolded: Bool
    let guestSharingEnabled: Bool
    let previewTunnelEnabled: Bool
    let webhookTasksAllowed: Bool
    let maxFileUploadBytes: Int?
    let supportsTriage: Bool
    let supportsGuardedTriage: Bool
    let supportsGuardedReplies: Bool
    let supportsCommandOutput: Bool
    let supportsRootBranchCheck: Bool
    let supportsQueuePreconditions: Bool
    let supportsSingleQueuedStart: Bool
    let supportsQueueCheckout: Bool
    let supportsDirectCheckout: Bool
    let supportsGuardedSteer: Bool
    let supportsTargetedSteer: Bool
    let supportsThreadWorkspaceMoves: Bool
    let supportsProjectFromScratch: Bool
    let supportsWorktreeSetupCancel: Bool
    let supportsForceStop: Bool
    let supportsGuardedStop: Bool
    let supportsDelegatedStop: Bool
    let supportsIssueTrackers: Bool
    let supportsIssueTrackerAccounts: Bool
    let supportsIssueLinkedThreads: Bool
    let supportsThreadPullRequestWatch: Bool
    let supportsFreshContext: Bool
    let supportsHandoff: Bool
    let supportsGuardedLink: Bool
    let supportsPeerLinkPairingCodes: Bool
    let secretSources: [SecretSource]
    let hiddenThreadTags: Set<String>
    let snoozePresets: [JSON]?
    let supportsThreadAutoSettle: Bool
    let supportsToolPreconditions: Bool
    let supportsCommitFileVersions: Bool
    let supportsGuardedPull: Bool
    let supportsCheckedPush: Bool
    let supportsCheckedStaging: Bool
    let supportsDirectoryWatch: Bool
    let favorites: [JSON]
    private let workspaceMode: String?
    private let useRemoteBase: Bool

    init(config: JSON = [:], synchronizedSocketID: Int? = nil) {
        self.synchronizedSocketID = synchronizedSocketID
        let settings = config["settings"]
        let limits = config["managedPolicy"]["limits"]
        guestSharingEnabled = settings["guestSharingEnabled"].bool == true && limits["connect"].bool != false
        previewTunnelEnabled = settings["enablePreviewTunnel"].bool != false && limits["previewTunnel"].bool != false
        webhookTasksAllowed = limits["webhookTasks"].bool != false
        let capabilities = config["environment"]["capabilities"]
        maxFileUploadBytes = capabilities["fileAttachments"]["maxUploadBytes"].int
        supportsTriage = capabilities["triage"].bool == true
        supportsGuardedTriage = capabilities["threadTriagePrecondition"].bool == true
        supportsGuardedReplies = capabilities["messageDispatchPrecondition"].bool == true &&
            capabilities["messageCheckoutPrecondition"].bool == true
        supportsCommandOutput = capabilities["commandOutputStreaming"].bool == true
        supportsRootBranchCheck = capabilities["rootBranchPrecondition"].bool == true
        supportsQueuePreconditions = capabilities["queuePreconditions"].bool == true
        supportsSingleQueuedStart = capabilities["singleQueuedStart"].bool == true
        supportsQueueCheckout = capabilities["queueCheckoutPreconditions"].bool == true
        supportsDirectCheckout = capabilities["directCheckoutPreconditions"].bool == true
        supportsGuardedSteer = capabilities["queuedSteerCheckout"].bool == true
        supportsTargetedSteer = capabilities["targetedSteer"].bool == true
        supportsThreadWorkspaceMoves = capabilities["threadWorkspaceMoves"].bool == true &&
            capabilities["threadWorkspaceMovePreconditions"].bool == true
        supportsProjectFromScratch = capabilities["threadProjectFromScratch"].bool == true
        supportsWorktreeSetupCancel = capabilities["worktreeSetupCancelPrecondition"].bool == true
        supportsForceStop = capabilities["threadForceStop"].bool == true
        supportsGuardedStop = capabilities["threadStopPrecondition"] == true
        supportsDelegatedStop = capabilities["delegatedStopPrecondition"] == true
        supportsIssueTrackers = capabilities["issues"] == true
        supportsIssueTrackerAccounts = capabilities["issueTrackerAccounts"] == true
        supportsIssueLinkedThreads = capabilities["issueLinkedThreads"].bool == true
        supportsThreadPullRequestWatch = capabilities["threadPullRequestWatch"].bool == true &&
            capabilities["threadPullRequestWatchPreconditions"].bool == true
        supportsFreshContext = capabilities["freshContext"].bool == true
        hiddenThreadTags = SidebarTags.hiddenTags(settings: settings)
        snoozePresets = settings["snoozePresets"].array
        supportsThreadAutoSettle = capabilities["threadAutoSettleOptOut"].bool == true
        supportsToolPreconditions = capabilities["threadToolOverridePreconditions"].bool == true
        supportsCommitFileVersions = capabilities["commitFileVersions"].bool == true
        supportsGuardedPull = capabilities["branchGuardedPull"] == true
        supportsCheckedPush = capabilities["checkedPush"] == true
        supportsCheckedStaging = capabilities["checkedStaging"] == true
        supportsDirectoryWatch = capabilities["directoryWatch"].bool == true
        supportsHandoff = capabilities["peerLinks"].bool == true &&
            settings["linkedEnvironmentsEnabled"].bool == true
        supportsGuardedLink = capabilities["peerLinkCreatePrecondition"].bool == true
        supportsPeerLinkPairingCodes = capabilities["peerLinkPairingCodes"].bool == true
        secretSources = SecretSource.configured(in: config)
        favorites = settings["favorites"].array ?? []
        let drivers = limits["providers"]["allowedDrivers"].array?.compactMap(\.string)
        allDriversBlocked = drivers?.isEmpty == true
        let ceiling = limits["maxRuntimeMode"].string.flatMap { Self.modes.firstIndex(of: $0) }
        modeCeiling = ceiling
        let modes = Array(Self.modes.prefix(ceiling.map { $0 + 1 } ?? Self.modes.count))
        preferredModel = settings["defaultModelSelection"]
        preferredMode = settings["defaultRuntimeMode"].string ?? "approval-required"
        overrides = settings["projectSettingsOverrides"].object ?? [:]
        defaultProjectScripts = settings["defaultProjectScripts"].array ?? []
        projectScriptOverrides = settings["projectScriptOverrides"].object ?? [:]
        workspaceMode = settings["defaultThreadEnvMode"].string
        useRemoteBase = settings["newWorktreesStartFromOrigin"].bool ?? true
        addProjectBaseDirectory = settings["addProjectBaseDirectory"].string
        newProjectsRoot = config["newProjectsRoot"].string
        offeredSourceControlProviders = settings["offeredSourceControlProviders"].object?.compactMapValues(\.bool) ?? [:]
        scratchWorkspaceRoot = config["scratchWorkspaceRoot"].string
        projectSettingsFolded = settings["projectSettingsFolded"].bool == true
        let snapshots = config["providers"].array ?? []
        let instances = settings["providerInstances"].object
        var access: [String: InstanceAccess] = [:]
        available = snapshots.compactMap { provider in
            guard let id = provider["instanceId"].string else { return nil }
            // A snapshot can outlive a removed account. Only the two default instances can run unconfigured.
            let fallback = instances == nil ? provider["enabled"].bool != false : id == "codex" || id == "claudeAgent"
            let rule = InstanceAccess(instance: instances?[id] ?? .null, provider: provider, allowedDrivers: drivers,
                                      fallbackEnabled: fallback)
            access[id] = rule
            guard !rule.blockedByPolicy, drivers == nil || rule.driver != nil,
                  provider["installed"].bool != false,
                  provider["auth"]["status"].string != "unauthenticated",
                  provider["availability"].string != "unavailable" else { return nil }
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
            var hiddenNames: [String: String] = [:]
            var models = inventory.compactMap { raw -> ChatModel? in
                guard let slug = raw["slug"].string else { return nil }
                if hidden.contains(slug), raw["isCustom"].bool != true {
                    // Another client can start a turn with a model hidden from this picker.
                    hiddenNames[slug] = raw["name"].string
                    return nil
                }
                let descriptors = raw["capabilities"]["optionDescriptors"].array ?? []
                return ChatModel(id: slug, name: raw["name"].string ?? slug,
                                 options: descriptors.compactMap(ChatOption.init),
                                 isDefault: raw["isDefault"].bool == true)
            }
            if !order.isEmpty {
                let rank = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: min)
                models.sort { rank[$0.id, default: .max] < rank[$1.id, default: .max] }
            }
            let reported = provider["supportedRuntimeModes"].array ?? []
            let supported = reported.isEmpty ? Self.modes : Self.modes.filter { reported.contains(.string($0)) }
            let allowed = supported.filter(modes.contains)
            guard !models.isEmpty, !allowed.isEmpty else { return nil }
            let label = provider["displayName"].string ?? settings["providerInstances"][id]["displayName"].string
            return ChatProvider(
                id: id, name: label ?? Self.names[id] ?? id.replacingOccurrences(of: "-", with: " ").capitalized,
                models: models, supportedRuntimeModes: supported, runtimeModes: allowed,
                supportsPlan: provider["showInteractionModeToggle"].bool == true,
                supportsRollback: provider["supportsConversationRollback"].bool,
                machineCommands: ["slashCommands": provider["slashCommands"], "skills": provider["skills"],
                                  "driver": rule.driver.map(JSON.string) ?? .null],
                status: provider["status"].string, checkingModels: checkingModels,
                favoriteAliases: ChatProvider.favoriteAliases(in: inventory), hiddenModelNames: hiddenNames
            )
        }
        for (id, instance) in instances ?? [:] where access[id] == nil {
            access[id] = InstanceAccess(instance: instance, allowedDrivers: drivers)
        }
        self.access = access
        providers = available.filter { access[$0.id]?.isEnabled(override: nil) == true }
    }

    func forProject(_ projectID: String) -> Self {
        forProject(projectID, legacyModel: nil)
    }

    func scripts(for project: Project) -> [JSON] {
        if let scripts = overrides[project.id]?["defaultProjectScripts"].array { return scripts }
        guard !projectSettingsFolded else { return defaultProjectScripts }
        // A legacy null means inherit, even when the old project row still has scripts.
        if let legacy = projectScriptOverrides[project.id] { return legacy.array ?? defaultProjectScripts }
        if let scripts = project.raw["scripts"].array, !scripts.isEmpty { return scripts }
        return defaultProjectScripts
    }

    func forProject(_ project: Project) -> Self {
        forProject(project.id, legacyModel: projectSettingsFolded ? nil : project.defaultModelSelection)
    }

    private func forProject(_ id: String, legacyModel: JSON?) -> Self {
        let overrides = overrides[id] ?? .null
        var result = self
        result.preferredMode = overrides["defaultRuntimeMode"].string ?? preferredMode
        result.projectInstances = overrides["providerInstances"].object ?? [:]
        if result.projectInstances != projectInstances {
            result.providers = available.filter { result.isEnabled($0.id) }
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

    private func isEnabled(_ id: String) -> Bool {
        let override = projectInstances[id]?["enabled"].bool
        return access[id]?.isEnabled(override: override) ?? (override != false)
    }

    func modelDenial(_ selection: ChatSelection) -> String? {
        let rule = access[selection.instanceId]
        if allDriversBlocked || rule?.blockedByPolicy == true {
            return String(localized: "Your organization does not allow this provider. Choose another model.")
        }
        if !isEnabled(selection.instanceId) {
            return String(localized: "This provider is off for this project. Choose another model.")
        }
        if rule?.requiredModels?.contains(selection.model) == false {
            return String(localized: "This model is unavailable. Choose another model.")
        }
        return nil
    }

    func runtimeModeDenial(_ mode: String) -> String? {
        guard let modeCeiling, let rank = Self.modes.firstIndex(of: mode), rank > modeCeiling else { return nil }
        return String(localized: "Your organization requires a lower permission level.")
    }

    func selectionDenial(_ selection: ChatSelection) -> String? {
        modelDenial(selection) ?? runtimeModeDenial(selection.runtimeMode)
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
        // Keep the thread's real mode visible. Changing it can restart work that was waiting on policy.
        let fallback = provider?.runtimeModes.first ?? "approval-required"
        let canUseDefault = provider?.runtimeModes.contains(preferredMode) ?? (runtimeModeDenial(preferredMode) == nil)
        let mode = runtimeMode ?? (canUseDefault ? preferredMode : fallback)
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
        let injected = Set((descriptor["promptInjectedValues"].array ?? []).compactMap(\.string))
        let fallback = options.first { $0["isDefault"].bool == true }?["id"].string
        let current = descriptor["currentValue"].string.flatMap { injected.contains($0) ? nil : $0 }
        self.init(id: id, name: name, choices: choices, defaultValue: (current ?? fallback).map(JSON.string),
                  injected: injected, fallback: fallback.map(JSON.string))
    }
}
