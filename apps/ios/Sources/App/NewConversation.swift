import UIKit

private struct ScratchUnavailable: LocalizedError {
    var errorDescription: String? { String(localized: "Couldn’t open No project on this machine.") }
}

extension Project {
    func isScratch(root: String?) -> Bool {
        if raw["isScratch"] == true { return true }
        guard let root, !root.isEmpty, !workspaceRoot.isEmpty else { return false }
        // The server can use Windows paths even when the client runs on iOS.
        if root == workspaceRoot { return true }
        let windows = root.hasPrefix("\\\\") || root.dropFirst().first == ":"
        func normalized(_ path: String) -> String {
            var value = windows ? path.lowercased().replacingOccurrences(of: "\\", with: "/") : path
            while value.last == "/", value != "/" { value.removeLast() }
            return value
        }
        return normalized(root) == normalized(workspaceRoot)
    }

    static func ensureScratchID(call: (String, JSON) async throws -> JSON) async throws -> String {
        let scratch = try await call("projects.ensureScratch", [:])
        guard let id = scratch["projectId"].string, !id.isEmpty else { throw ScratchUnavailable() }
        return id
    }

    // ensureScratch can finish before its project reaches the shell subscription.
    static func scratch(_ id: String, in updates: AsyncThrowingStream<ShellSnapshot, Error>) async throws -> Project {
        return try await withThrowingTaskGroup(of: Project.self) { group in
            group.addTask {
                for try await shell in updates where !shell.isCached {
                    if let project = shell.projects.first(where: { $0.id == id }) {
                        guard project.raw["archivedAt"] == .null else { throw ScratchUnavailable() }
                        return project
                    }
                }
                throw ScratchUnavailable()
            }
            group.addTask {
                try await Task.sleep(for: .seconds(10))
                throw ScratchUnavailable()
            }
            defer { group.cancelAll() }
            guard let project = try await group.next() else { throw ScratchUnavailable() }
            return project
        }
    }
}

extension ThreadSummary {
    var checkout: JSON {
        guard let worktreePath, !worktreePath.isEmpty else { return ["type": "root"] }
        var checkout: JSON = ["type": "existing_worktree", "worktreePath": .string(worktreePath)]
        if let branch, !branch.isEmpty { checkout["branch"] = .string(branch) }
        return checkout
    }
}

private extension ComposerDraft {
    var untouched: Bool { self == Self(workspace: initialWorkspace, initialWorkspace: initialWorkspace) }
}

struct SidebarDraft: Equatable, Sendable {
    let id: String
    let projectID: String
    let key: String?
    var title = String(localized: "Draft")
    var checkout: String?

    func detail(project: String?) -> String {
        [project, checkout].compactMap { $0 }.joined(separator: " · ")
    }

    func label(project: String?, wrapTitle: Bool = true) -> SidebarList.Label {
        let draft = String(localized: "Draft")
        let detail = [title == draft ? "" : draft, detail(project: project)].filter { !$0.isEmpty }.joined(separator: " · ")
        return .init(title: title, detail: detail, date: nil, state: .draft, unread: false, wrapTitle: wrapTitle)
    }
}

@MainActor struct ProjectDraft {
    let id: String
    let project: Project
    let key: String?
    let title: String
    let detail: String
    private let draft: ComposerDraft

    // Links, reviews and shares target new/<project>. Only use a numbered slot for
    // a specific checkout or when the ordinary draft is already in use.
    static func start(environmentID: String, projectID: String, checkout: JSON? = nil, open: Set<String>) -> String? {
        let ordinary = environmentID + "/new/" + projectID
        if checkout == nil, !open.contains(ordinary), ComposerDrafts.readIfValid(ordinary) == ComposerDraft() {
            return nil
        }
        var slot = 0
        while true {
            let key = "checkout/\(slot)/\(projectID)"
            let id = environmentID + "/" + key
            if !open.contains(id), ComposerDrafts.readIfValid(id)?.untouched == true {
                ComposerDrafts.save(ComposerDraft(workspace: checkout, initialWorkspace: checkout), for: id)
                return key
            }
            slot += 1
        }
    }

    static func read(_ id: String, environmentID: String, value: ComposerDraft? = nil) -> (preview: SidebarDraft, draft: ComposerDraft)? {
        let prefix = environmentID + "/"
        guard id.hasPrefix(prefix) else { return nil }
        let path = id.dropFirst(prefix.count)
        let projectID: Substring
        let key: String?
        if path.hasPrefix("new/") {
            projectID = path.dropFirst("new/".count)
            key = nil
        } else if path.hasPrefix("checkout/") {
            let parts = path.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
            guard parts.count == 3, let slot = Int(parts[1]), slot >= 0 else { return nil }
            projectID = parts[2]
            key = String(path)
        } else { return nil }
        guard let draft = value ?? ComposerDrafts.readIfValid(id), !draft.untouched else { return nil }
        let text = draft.text.prefix(120).trimmingCharacters(in: .whitespacesAndNewlines)
        let title = text.isEmpty ? draft.attachments.first?.name ?? String(localized: "Draft") : text
        return (SidebarDraft(id: id, projectID: String(projectID), key: key, title: title,
                             checkout: draft.workspace.map(NewWorkspacePicker.title(for:))), draft)
    }

    static func saved(environmentID: String, projects: [Project], scratchRoot: String? = nil) -> [Self] {
        let byID = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
        return ComposerDrafts.keys(startingWith: environmentID + "/").compactMap { id -> Self? in
            guard let (preview, draft) = read(id, environmentID: environmentID),
                  let project = byID[preview.projectID] else { return nil }
            let name = project.isScratch(root: scratchRoot) ? String(localized: "No project") : project.title
            return Self(id: id, project: project, key: preview.key, title: preview.title,
                        detail: preview.detail(project: name), draft: draft)
        }.sorted { $0.id < $1.id }
    }

    func canDiscard(open: Set<String>) -> Bool {
        draft.pendingSend == nil && !open.contains(id)
    }

    func discard(open: Set<String>) -> Bool {
        guard canDiscard(open: open), ComposerDrafts.readIfValid(id) == draft else { return false }
        var unused = Set(draft.attachments.map(\.id))
        if !unused.isEmpty {
            // Files are shared across environments. A pending send can still own
            // an attachment that is no longer in the editable message.
            for other in ComposerDrafts.keys(startingWith: "") where other != id {
                guard let saved = ComposerDrafts.readIfValid(other) else { return false }
                unused.subtract(saved.attachments.map(\.id))
                unused.subtract(saved.pendingSend?.message.attachments.map(\.id) ?? [])
                if unused.isEmpty { break }
            }
        }
        ComposerDrafts.save(.init(), for: id)
        ComposerDrafts.persist()
        for file in draft.attachments where unused.contains(file.id) { file.remove() }
        return true
    }
}

extension WorkspaceController {
    func newScratchThread() {
        guard sidebar.canWrite, catalog?.scratchWorkspaceRoot != nil else {
            reportFailure(ScratchUnavailable())
            return
        }
        cancelOpening()
        skipRestoration()
        opening = Task { [weak self, rpc, data] in
            do {
                let id = try await Project.ensureScratchID { try await rpc.call($0, $1) }
                try Task.checkCancellation()
                let project = try await Project.scratch(id, in: data.shell())
                guard !Task.isCancelled, let self else { return }
                opening = nil
                guard viewIfLoaded?.window != nil, presentedViewController == nil else { return }
                guard canOperate else { throw ScratchUnavailable() }
                openFreshDraft(project, checkout: nil)
            } catch {
                guard !Task.isCancelled else { return }
                self?.opening = nil
                self?.reportFailure(error)
            }
        }
    }

    func canStartOnSameCheckout(_ thread: ThreadSummary) -> Bool {
        guard sidebar.canWrite, let project = project(thread.projectId) else { return false }
        return project.raw["archivedAt"] == .null && !project.isScratch(root: catalog?.scratchWorkspaceRoot)
    }

    func newThreadOnSameCheckout(as source: ThreadSummary) {
        let thread = snapshot.threads.first { $0.id == source.id } ?? source
        guard canStartOnSameCheckout(thread), let project = project(thread.projectId) else { return }
        startFreshDraft(project, checkout: thread.checkout)
    }

    var openDraftIDs: Set<String> {
        ComposerViewController.openDraftIDs.union(openChats.map(\.draftID))
    }

    func startFreshDraft(_ selected: Project, checkout: JSON? = nil) {
        guard canOperate, let project = project(selected.id), project.raw["archivedAt"] == .null else { return }
        openFreshDraft(project, checkout: checkout)
    }

    private func openFreshDraft(_ project: Project, checkout: JSON?) {
        cancelOpening()
        let next = ChatController(workspace: self, project: project, thread: nil)
        next.newDraftKey = ProjectDraft.start(environmentID: environment.id, projectID: project.id,
                                             checkout: checkout, open: openDraftIDs)
        showChat(next, linked: false)
    }

    func resumeDraft(_ selected: Project, key: String?) {
        let id = environment.id + "/" + (key ?? "new/" + selected.id)
        let existing = openChats.first { $0.draftID == id && $0.threadID == nil }
        guard canWrite, environment.permissions.contains("orchestration:read"),
              let project = project(selected.id), project.raw["archivedAt"] == .null,
              existing != nil || ProjectDraft.read(id, environmentID: environment.id)?.preview.projectID == project.id else { return }
        cancelOpening()
        let page = existing ?? ChatController(workspace: self, project: project, thread: nil)
        page.newDraftKey = key
        showChat(page, linked: false)
    }
}
