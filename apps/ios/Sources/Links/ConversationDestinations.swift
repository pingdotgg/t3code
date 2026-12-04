import Foundation

extension ConversationLink {
    var pullRequestURL: String? {
        guard let repository, let pullRequestNumber else { return nil }
        return "https://github.com/\(repository)/pull/\(pullRequestNumber)"
    }

    var newDraft: String {
        [text, pullRequestURL].compactMap { $0 }.joined(separator: "\n\n")
    }

    func matches(_ project: Project) -> Bool {
        guard let repository else { return false }
        let identity = project.raw["repositoryIdentity"]
        let key = (identity["origin"]["canonicalKey"].string ?? identity["canonicalKey"].string)?.lowercased()
        return ["github.com", "git.cafe", "staging.git.cafe"].contains { key == $0 + "/" + repository.lowercased() }
    }

    func linkedThread(in threads: [ThreadSummary]) -> ThreadSummary? {
        if let threadID {
            return threads.first { $0.id == threadID } ?? threads.first { $0.id == alternateThreadID }
        }
        guard let repository, let pullRequestNumber else { return nil }
        return threads.lazy.filter { thread in
            guard thread.archivedAt == nil, thread.raw["lineage"]["sideChat"].bool != true else { return false }
            let links = thread.raw["pullRequests"].array ?? [thread.raw["linkedPullRequest"]]
            return links.contains { link in
                let host = link["host"].string ?? link["url"].string.flatMap { URL(string: $0)?.host }
                return host?.lowercased() == "github.com" && link["number"].int == pullRequestNumber &&
                    link["repository"].string?.lowercased() == repository.lowercased() &&
                    link["source"].string != "stack-dismissed"
            }
        }.max { ($0.updatedAt ?? .distantPast) < ($1.updatedAt ?? .distantPast) }
    }

    func requestedSelection(in catalog: ProviderCatalog?) -> (choice: ChatSelection?, label: String?) {
        guard let provider, !provider.isEmpty else { return (nil, nil) }
        let driver = provider == "claude" ? "claudeagent" : provider
        let instances = catalog?.providers.filter {
            ($0.driver ?? $0.id).lowercased() == driver && ($0.status == nil || $0.status == "ready" || $0.status == "warning")
        } ?? []
        let candidates = instances.filter { $0.status != "warning" } + instances.filter { $0.status == "warning" }
        let requested = model.flatMap { $0.isEmpty ? nil : $0 }
        func selection(_ instance: ChatProvider, _ model: ChatModel) -> ChatSelection? {
            catalog?.selection(modelSelection: ["instanceId": .string(instance.id), "model": .string(model.id)])
        }
        if let requested {
            for instance in candidates {
                if let match = instance.models.first(where: { $0.id == requested }) {
                    return (selection(instance, match), "\(instance.name) · \(match.name)")
                }
            }
        }
        guard let instance = candidates.first,
              let fallback = instance.models.first(where: \.isDefault) ?? instance.models.first else {
            return (nil, String(localized: "Requested provider unavailable. Uses your default."))
        }
        let label = requested == nil ? "\(instance.name) · \(fallback.name)"
            : String(localized: "Requested model unavailable. Uses \(instance.name) · \(fallback.name).")
        return (selection(instance, fallback), label)
    }
}
