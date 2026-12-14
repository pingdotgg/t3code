import Foundation

struct ComposerCommand: Equatable, Sendable {
    enum Kind: Sendable { case local, provider, skill }
    let name: String
    let detail: String?
    let kind: Kind

    var token: String { (kind == .skill ? "$" : "/") + name }
}

struct ComposerCommands: Sendable {
    static let localOnly: Set<String> = ["model", "clear", "side", "btw", "usage-limits"]
    static let reserved = localOnly.union(["plan", "default"])
    private let skills: [ComposerCommand]
    private let commands: [ComposerCommand]
    let pending: Bool

    init(snapshot: JSON, driver: String?) {
        pending = snapshot["slashCommandsPending"].bool == true
        var names = Set<String>()
        skills = (snapshot["skills"].array ?? []).compactMap { skill in
            guard skill["enabled"].bool == true, skill["userInvocable"].bool != false,
                  let name = skill["name"].string, !name.isEmpty,
                  names.insert(name.lowercased()).inserted else { return nil }
            return ComposerCommand(name: name, detail: skill["shortDescription"].string ?? skill["description"].string,
                                   kind: .skill)
        }
        for skill in snapshot["skills"].array ?? [] {
            if let name = skill["name"].string { names.insert(name.lowercased()) }
        }
        commands = (snapshot["slashCommands"].array ?? []).compactMap { command in
            guard let name = command["name"].string, !name.isEmpty,
                  !Self.reserved.contains(name.lowercased()),
                  !(driver == "codex" && name.lowercased() == "feedback"),
                  names.insert(name.lowercased()).inserted else { return nil }
            return ComposerCommand(name: name, detail: command["input"]["hint"].string ?? command["description"].string,
                                   kind: .provider)
        }
    }

    func matches(_ trigger: ComposerTrigger, local: [String], inThread: Bool) -> [ComposerCommand] {
        var candidates = [ComposerCommand]()
        if trigger.marker == "/" {
            let atStart = trigger.range.location == 0
            candidates += local.filter { atStart || $0 == "model" }.map {
                ComposerCommand(name: $0, detail: nil, kind: .local)
            }
            if atStart { candidates += commands.filter { inThread || $0.name != "compact" } }
        }
        candidates += skills
        let query = trigger.query.lowercased()
        if query.isEmpty { return Array(candidates.prefix(20)) }
        return Array(candidates.filter { $0.name.lowercased().contains(query) || $0.detail?.localizedStandardContains(query) == true }
            .sorted { score($0, query) < score($1, query) }.prefix(20))
    }

    private func score(_ item: ComposerCommand, _ query: String) -> Int {
        let name = item.name.lowercased()
        if name == query { return 0 }
        if name.hasPrefix(query) { return 1 }
        return name.contains(query) ? 2 : 3
    }

    // Adapters expand $name themselves. Keep everything after the command, including newlines.
    func expandingSkill(in text: String) -> String {
        guard let command = SlashInput(text), !Self.reserved.contains(command.name),
              let skill = skills.first(where: { $0.name.lowercased() == command.name }) else { return text }
        return skill.token + text.dropFirst(command.length)
    }
}

struct SlashInput {
    // Match the host's command token. A path like /tmp/log is ordinary text.
    static func commandName(in text: String) -> Substring? {
        let message = text.drop(while: \.isWhitespace)
        guard message.first == "/" else { return nil }
        let name = message.dropFirst().prefix { !$0.isWhitespace }
        guard !name.isEmpty, name.allSatisfy({
            $0.isASCII && ($0.isLetter || $0.isNumber || "_:-".contains($0))
        }) else { return nil }
        return name
    }

    let name: String
    let arguments: String
    let length: Int

    init?(_ text: String) {
        guard text.first == "/" else { return nil }
        let token = text.prefix { !$0.isWhitespace }
        guard token.count > 1, !token.dropFirst().contains("/") else { return nil }
        name = token.dropFirst().lowercased()
        length = token.count
        arguments = text.dropFirst(length).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// A search changing from "/r" to "/review" must share the same workspace discovery.
@MainActor final class WorkspaceCommands {
    private struct Scope: Equatable {
        let instanceID: String
        let cwd: String
    }
    private var scope: Scope?
    private var result: ComposerCommands?
    private var request: Task<ComposerCommands, Never>?
    private var expires = Date.distantPast
    private var fresh = false

    func invalidate(fresh: Bool = false) {
        request?.cancel()
        request = nil
        scope = nil
        result = nil
        self.fresh = fresh
    }

    func cached(provider: ChatProvider, cwd: String) -> ComposerCommands? {
        guard scope == Scope(instanceID: provider.id, cwd: cwd), expires > Date() else { return nil }
        return result
    }

    func load(provider: ChatProvider, cwd: String, rpc: RPCClient) async -> ComposerCommands {
        let key = Scope(instanceID: provider.id, cwd: cwd)
        if scope == key {
            if let request { return await request.value }
            if let result, expires > Date() { return result }
        }
        request?.cancel()
        result = nil
        scope = key
        let machine = provider.machineCommands
        let task = Task { [fresh] in
            let response = try? await rpc.call("server.refreshProviders", [
                "instanceId": .string(provider.id), "cwd": .string(cwd), "fresh": .bool(fresh),
                "workspaceSnapshotsOnDemand": true, "providerCatalogsOnDemand": true,
            ])
            let instance = response?["providers"].array?.first { $0["instanceId"].string == provider.id }
            let snapshot = instance?["workspaceSnapshots"].array?.first { $0["cwd"].string == cwd }
            var source = snapshot ?? machine
            if response == nil { source["slashCommandsPending"] = true }
            return ComposerCommands(snapshot: source, driver: machine["driver"].string)
        }
        fresh = false
        request = task
        let value = await task.value
        if scope == key, !task.isCancelled {
            result = value
            expires = Date(timeIntervalSinceNow: value.pending ? 10 : 300)
            request = nil
        }
        return value
    }
}
