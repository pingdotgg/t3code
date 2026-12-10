import Foundation

struct ServerPreferences {
    let permissions: Set<String>
    let config: JSON

    func allows(_ path: String, scope: String = "settings:write") -> Bool {
        guard permissions.contains(scope) else { return false }
        let locks = config["managedPolicy"]["lockedSettings"].array ?? []
        return !locks.contains { field in
            guard let locked = field.string else { return false }
            return path == locked || locked.hasPrefix(path + ".") || path.hasPrefix(locked + ".")
        }
    }

    func provider(_ id: String) -> JSON? {
        let allowed = config["managedPolicy"]["limits"]["providers"]["allowedDrivers"].array
        return config["providers"].array?.first {
            $0["instanceId"].string == id && allowed?.contains($0["driver"]) != false
        }
    }

    func canEditProvider(_ id: String) -> Bool {
        provider(id) != nil && allows("providerInstances." + id, scope: "providers:manage")
    }

    enum AccountChange {
        case enabled(Bool)
        case usage(Bool)
        case name(String)
    }

    func updateProvider(_ id: String, _ change: AccountChange) -> JSON? {
        guard canEditProvider(id), let driver = provider(id)?["driver"].string,
              let instances = config["settings"]["providerInstances"].object else { return nil }
        // The server replaces one instance. Preserve its redacted fields and driver-specific options.
        var instance = instances[id] ?? ["driver": .string(driver)]
        guard instance["driver"].string == driver else { return nil }
        switch change {
        case let .enabled(value): instance["enabled"] = .bool(value)
        case let .usage(value): instance["usageAccess"] = value ? "allowed" : "denied"
        case let .name(value):
            var fields = instance.object ?? [:]
            fields["displayName"] = value.isEmpty ? nil : .string(value)
            instance = .object(fields)
        }
        return ["patch": [:], "providerInstanceMutation": [
            "operation": "upsert", "instanceId": .string(id), "instance": instance
        ]]
    }

    func showModel(_ visible: Bool, id: String, model: String) -> JSON? {
        guard allows("providerModelPreferences." + id),
              let entry = provider(id)?["models"].array?.first(where: { $0["slug"].string == model }),
              entry["isCustom"].bool != true else { return nil }
        return ["patch": ["setModelsHidden": [[
            "provider": .string(id), "model": .string(model), "hidden": .bool(!visible)
        ]]]]
    }
}

struct UsageReset {
    let name: String
    let detail: String?
    let count: Int
    let expires: JSON
    let input: JSON

    static func choices(_ credits: JSON, target: JSON) -> [Self] {
        if target["instanceId"].string != nil, let options = credits["options"].array {
            return options.compactMap { option in
                guard let id = option["creditId"].string, let label = option["label"].string else { return nil }
                var input = target
                input["creditId"] = .string(id)
                return Self(name: label, detail: option["description"].string,
                            count: option["availableCount"].int ?? 0, expires: option["expiresAt"], input: input)
            }
        }
        guard let count = credits["availableCount"].int else { return [] }
        var input = target
        if target["sourceId"].string != nil {
            // Hub credits are bound to both the displayed account and the exact credit.
            guard target["accountId"].string != nil, let id = credits["nextCreditId"].string else { return [] }
            input["creditId"] = .string(id)
        } else if target["instanceId"].string == nil { return [] }
        return [Self(name: String(localized: "Reset credits"), detail: nil, count: count,
                     expires: credits["nextExpiresAt"], input: input)]
    }
}

struct ServerUpgrade: Equatable, Sendable {
    let source: RPCSubscription
    let machine: String
    let current: String
    let method: String
    let spec: String

    // The host registry exposes Stable and Nightly. Never turn a version check into a track switch.
    static func track(_ version: String) -> String? {
        if version.wholeMatch(of: #/[0-9]+\.[0-9]+\.[0-9]+/#) != nil { return "latest" }
        if version.wholeMatch(of: #/[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+/#) != nil { return "nightly" }
        return nil
    }

    init?(_ preferences: ServerPreferences, source: RPCSubscription, machine: String) {
        let host = preferences.config["environment"]
        let capabilities = host["capabilities"]
        let policy = preferences.config["managedPolicy"]["limits"]["updates"]
        guard preferences.permissions.isSuperset(of: ["orchestration:read", "environment:maintain"]),
              host["environmentId"].string == machine,
              capabilities["npmReleaseLookup"] == true, let current = host["serverVersion"].string,
              let spec = Self.track(current), policy["mode"] != "off",
              spec == "latest" || policy["allowNightly"] != false,
              let method = capabilities["serverSelfUpdate"].string,
              method == "boot-service" || method == "respawn" ||
                (method == "desktop-managed" && capabilities["desktopAppUpdate"] == true) else { return nil }
        self.source = source
        self.machine = machine
        self.current = current
        self.method = method
        self.spec = spec
    }

    func newer(_ target: String) -> Bool {
        Self.track(target) == spec && current.compare(target, options: .numeric) == .orderedAscending
    }

    func committed(_ ready: JSON, target: String, id: String?) -> Bool {
        let host = ready["environment"]
        guard host["environmentId"].string == machine, host["serverVersion"].string == target else { return false }
        guard let id, !id.isEmpty else { return method != "boot-service" }
        let outcome = ready["updateOutcome"]
        return outcome["id"].string == id && outcome["status"] == "committed" &&
            outcome["fromVersion"].string == current && outcome["targetVersion"].string == target
    }
}

struct ProviderUpgrade: Equatable {
    let instance: String
    let driver: String
    let latest: String
    private let installed: JSON
    private let settings: JSON
    private let name: JSON

    static func busy(_ provider: JSON) -> Bool {
        let status = provider["updateState"]["status"]
        return status == "running" || status == "queued"
    }

    init?(_ preferences: ServerPreferences, instance: String) {
        guard preferences.permissions.isSuperset(of: ["orchestration:read", "providers:manage"]),
              let provider = preferences.provider(instance),
              provider["enabled"] == true, provider["installed"] == true, provider["availability"] != "unavailable",
              !Self.busy(provider), let driver = provider["driver"].string else { return nil }
        let advisory = provider["versionAdvisory"]
        let compatibility = provider["compatibilityAdvisory"]["latestVersionStatus"]
        let settings = preferences.config["settings"]["providerInstances"][instance]
        guard advisory["status"] == "behind_latest", advisory["canUpdate"] == true,
              let latest = advisory["latestVersion"].string, !latest.isEmpty,
              compatibility != "broken", compatibility != "unsupported",
              settings["enabled"] != false, settings["config"]["enabled"] != false,
              settings["driver"] == .null || settings["driver"].string == driver else { return nil }
        self.instance = instance
        self.driver = driver
        self.latest = latest
        self.settings = settings
        self.name = provider["displayName"]
        self.installed = [provider["installedVersion"], provider["version"], provider["runtimePaths"]]
    }
}
