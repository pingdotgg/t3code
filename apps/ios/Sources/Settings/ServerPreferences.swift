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
