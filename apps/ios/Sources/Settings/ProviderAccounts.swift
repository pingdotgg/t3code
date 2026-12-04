import Foundation

extension ServerPreferences {
    func signInProvider(_ id: String) -> JSON? {
        guard permissions.contains("providers:manage"), let provider = provider(id) else { return nil }
        return ProviderSignIn.supports(provider) ? provider : nil
    }

    var canAddClaude: Bool {
        let policy = config["managedPolicy"]
        return permissions.contains("providers:manage")
            && policy["limits"]["providers"]["allowedDrivers"].array?.contains("claudeAgent") != false
            && policy["lockedSettings"].array?.contains("providerInstances") != true
            && config["settings"]["providerInstances"].object != nil
    }

    func canEditClaude(_ id: String) -> Bool {
        guard canEditProvider(id), provider(id)?["driver"] == "claudeAgent", signInProvider(id) == nil else { return false }
        let instance = config["settings"]["providerInstances"][id]
        return instance["driver"] == "claudeAgent" || (id == "claudeAgent" && instance == .null)
    }

    func removeClaude(_ id: String) -> JSON? {
        guard id != "claudeAgent", canEditClaude(id) else { return nil }
        return ["patch": [:], "providerInstanceMutation": ["operation": "remove", "instanceId": .string(id)]]
    }

    func saveClaude(_ id: String?, name: String, folder: String) -> JSON? {
        guard let instances = config["settings"]["providerInstances"].object else { return nil }
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let folder = folder.trimmingCharacters(in: .whitespacesAndNewlines)
        let target: String
        var instance: [String: JSON]
        if let id {
            guard canEditClaude(id) else { return nil }
            target = id
            instance = instances[id]?.object ?? ["driver": "claudeAgent"]
        } else {
            guard canAddClaude, !name.isEmpty, !folder.isEmpty else { return nil }
            // Match the mobile instance IDs, including the reserved default and collision suffix.
            let slug = name.lowercased().replacingOccurrences(of: "[^a-z0-9]+", with: "_", options: .regularExpression)
                .trimmingCharacters(in: CharacterSet(charactersIn: "_")).prefix(48)
            let base = slug.isEmpty ? "claudeAgent" : "claudeAgent_" + slug
            var candidate = base
            var index = 2
            while candidate == "claudeAgent" || instances[candidate] != nil {
                let suffix = "_\(index)"
                candidate = String(base.prefix(64 - suffix.count)) + suffix
                index += 1
            }
            guard allows("providerInstances." + candidate, scope: "providers:manage") else { return nil }
            target = candidate
            instance = ["driver": "claudeAgent", "enabled": true]
        }
        var options = instance["config"]?.object ?? [:]
        options["homePath"] = folder.isEmpty ? nil : .string(folder)
        instance["config"] = options.isEmpty ? nil : .object(options)
        instance["displayName"] = name.isEmpty ? nil : .string(name)
        return ["patch": [:], "providerInstanceMutation": [
            "operation": id == nil ? "create" : "upsert", "instanceId": .string(target), "instance": .object(instance)
        ]]
    }
}

struct ProviderSignIn {
    let provider: JSON
    let state: JSON

    static func supports(_ provider: JSON) -> Bool {
        provider["setup"]["canAuthenticate"] == true || (provider["driver"] == "acpRegistry" && provider["installed"] == true)
    }

    var active: Bool { ["starting", "waiting", "verifying"].contains(state["phase"]) }
    var signedIn: Bool {
        provider["auth"]["status"] == "authenticated"
            || (provider["auth"]["status"] == "unknown" && state["phase"] == "succeeded")
    }
    var methods: [JSON] { state["methods"].array ?? [] }
    var discovering: Bool { provider["driver"] == "acpRegistry" && !signedIn && state["methods"] == .null }
    var external: Bool {
        !signedIn && (provider["setup"]["canAuthenticate"] == false || (provider["driver"] == "acpRegistry" && methods.isEmpty && !discovering))
    }
    var canStart: Bool {
        !active && !discovering && !external && provider["enabled"] == true && provider["installed"] == true
            && provider["setup"]["canAuthenticate"] != false
    }
    var canLogout: Bool {
        !active && signedIn && (provider["auth"]["canLogout"].bool ?? provider["setup"]["canAuthenticate"].bool) == true
    }
    var usesCredentials: Bool {
        provider["driver"] == "antigravity" && ["gemini-api-key", "agent-platform"].contains(provider["auth"]["type"])
    }
    var flow: String? { active ? state["flowId"].string : nil }
    var interaction: JSON { flow == nil ? .null : state["interaction"] }

    static func webURL(_ value: JSON) -> URL? {
        guard let raw = value.string, let url = URL(string: raw),
              ["http", "https"].contains(url.scheme?.lowercased()), url.host?.isEmpty == false,
              url.user == nil, url.password == nil else { return nil }
        return url
    }

    var url: URL? {
        guard flow != nil else { return nil }
        let direct = interaction["type"] == "browser" || interaction["type"] == "deviceCode"
        return Self.webURL(direct ? interaction["url"] : state["authorizationUrl"])
    }

    // Terminal output can change while the user types. Only replace fields when the prompt changes.
    struct Form: Equatable {
        enum Kind: Equatable {
            case callback(URL), terminal, credentials([JSON])
        }

        let flow: String
        let interaction: String?
        let kind: Kind
    }

    var form: Form? {
        guard let flow else { return nil }
        let id = interaction["id"].string
        if let url, interaction == .null || (interaction["type"] == "browser" && interaction["acceptsCallback"] == true) {
            return Form(flow: flow, interaction: id, kind: .callback(url))
        }
        guard let id else { return nil }
        switch interaction["type"] {
        case "terminal": return Form(flow: flow, interaction: id, kind: .terminal)
        case "credentials": return Form(flow: flow, interaction: id, kind: .credentials(interaction["fields"].array ?? []))
        default: return nil
        }
    }

    func response(_ response: JSON) -> JSON? {
        guard let flow, let id = interaction["id"].string, response["type"] == interaction["type"] else { return nil }
        return ["instanceId": provider["instanceId"], "flowId": .string(flow), "interactionId": .string(id), "response": response]
    }

    func submission(_ submitted: Form, values: [String: String]) -> (method: String, input: JSON)? {
        guard submitted == form, values.values.allSatisfy({ $0.utf16.count <= 16_384 }) else { return nil }
        let input: JSON?
        switch submitted.kind {
        case .callback:
            guard let url = values["callback"]?.trimmingCharacters(in: .whitespacesAndNewlines), !url.isEmpty else { return nil }
            return ("provider.auth.complete", [
                "instanceId": provider["instanceId"], "flowId": .string(submitted.flow), "callbackUrl": .string(url)
            ])
        case .terminal:
            let data = (values["input"] ?? "") + "\r"
            guard data.utf16.count <= 4_096 else { return nil }
            input = response(["type": "terminal", "data": .string(data)])
        case let .credentials(fields):
            let names = Set(fields.compactMap { $0["name"].string })
            guard names.count <= 16, values.keys.allSatisfy(names.contains) else { return nil }
            input = response(["type": "credentials", "values": .object(values.mapValues(JSON.string))])
        }
        return input.map { ("provider.auth.respond", $0) }
    }
}
