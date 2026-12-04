import Foundation

// Only subscribe to a child's transcript while the shell says it needs approval.
struct PromptScope: Equatable, Sendable {
    var children: [String: String] = [:]
    var usage: ThreadPrompt?

    init(_ shell: ShellSnapshot, threadID: String) {
        guard !shell.isCached else { return }
        var parents: [String: String] = [:]
        var waiting: [(String, String)] = []
        for thread in shell.threads {
            if thread.id == threadID {
                usage = LimitRecovery.prompt(thread)
                continue
            }
            guard let parent = thread.parentThreadId else { continue }
            let lineage = thread.raw["lineage"]
            guard lineage["relationshipToParent"] == "subagent" || lineage["sideChat"] == true else { continue }
            parents[thread.id] = parent
            if thread.archivedAt == nil, let kind = thread.raw["pendingRuntimeRequest"]["kind"].string,
               !["user_input", "auth_refresh", "dynamic_tool_call"].contains(kind) {
                waiting.append((thread.id, thread.title))
            }
        }
        for (id, title) in waiting {
            var cursor = id
            var seen = Set<String>()
            while let parent = parents[cursor], seen.insert(cursor).inserted {
                if parent == threadID { children[id] = title; break }
                cursor = parent
            }
        }
    }
}

@MainActor final class RelatedPrompts {
    private(set) var finished = false
    private var shell: Task<Void, Never>?
    private var children: [String: Task<Void, Never>] = [:]
    private var approvals: [String: [ThreadPrompt]] = [:]
    private var scope: PromptScope?
    private let changed: () -> Void

    init(workspace: WorkspaceData, threadID: String, changed: @escaping () -> Void) {
        self.changed = changed
        shell = Task.detached { [weak self] in
            do {
                for try await snapshot in await workspace.shell() {
                    guard !Task.isCancelled else { return }
                    await self?.update(PromptScope(snapshot, threadID: threadID), workspace: workspace)
                }
            } catch { }
            await self?.clear()
        }
    }

    deinit {
        shell?.cancel()
        for task in children.values { task.cancel() }
    }

    var prompts: [ThreadPrompt] {
        guard let scope else { return [] }
        var result: [ThreadPrompt] = []
        for id in approvals.keys.sorted() {
            for var prompt in approvals[id] ?? [] {
                prompt.origin = scope.children[id]
                result.append(prompt)
            }
        }
        if let usage = scope.usage { result.append(usage) }
        return result
    }

    private func clear() {
        finished = true
        scope = nil
        for task in children.values { task.cancel() }
        children.removeAll()
        approvals.removeAll()
        changed()
    }

    private func update(_ next: PromptScope, workspace: WorkspaceData) {
        guard scope != next else { return }
        scope = next
        for id in children.keys where next.children[id] == nil {
            children.removeValue(forKey: id)?.cancel()
            approvals[id] = nil
        }
        for id in next.children.keys where children[id] == nil {
            children[id] = Task { [weak self] in
                do {
                    for try await detail in await workspace.thread(id) {
                        guard !Task.isCancelled else { return }
                        self?.set(detail.isCached ? [] : detail.prompts.filter { $0.kind == .approval }, for: id)
                    }
                } catch {
                    if !Task.isCancelled { self?.set([], for: id) }
                }
            }
        }
        changed()
    }

    private func set(_ value: [ThreadPrompt], for id: String) {
        guard approvals[id] != value else { return }
        approvals[id] = value
        changed()
    }
}
