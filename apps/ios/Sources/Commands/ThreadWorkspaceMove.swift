import UIKit

struct ThreadWorkspaceMove {
    enum Target {
        case project(Project), scratch, folder(String)
    }

    let thread: ThreadSummary
    private let workspaceRoot: String
    let directory: String
    let scratch: Bool
    var usesProjectFolder: Bool { !scratch && thread.worktreePath == nil }

    init?(_ thread: ThreadSummary, project: Project?, scratchRoot: String?) {
        guard thread.canChangeWorkspace, let project, project.id == thread.projectId else { return nil }
        self.thread = thread
        workspaceRoot = project.workspaceRoot
        directory = thread.worktreePath ?? project.workspaceRoot
        scratch = project.isScratch(root: scratchRoot)
        guard !directory.isEmpty else { return nil }
    }

    func includes(_ project: Project, scratchRoot: String?) -> Bool {
        project.raw["archivedAt"] == .null && !project.workspaceRoot.isEmpty && !project.isScratch(root: scratchRoot) &&
            (project.id != thread.projectId || thread.worktreePath != nil)
    }

    func matches(_ row: ThreadSummary?, project: Project?, scratchRoot: String?) -> Bool {
        guard let row, row.id == thread.id, row.projectId == thread.projectId,
              (row.worktreePath == nil) == (thread.worktreePath == nil),
              let latest = Self(row, project: project, scratchRoot: scratchRoot) else { return false }
        return latest.scratch == scratch && latest.directory.utf8.elementsEqual(directory.utf8) &&
            latest.workspaceRoot.utf8.elementsEqual(workspaceRoot.utf8)
    }

    func request(to target: Target, projects: [Project], scratchRoot: String?, recovery: WorkspaceFolderFailure? = nil) -> JSON? {
        if let recovery, !directory.utf8.elementsEqual(recovery.path.utf8) { return nil }
        let destination: JSON
        switch target {
        case .project(let selected):
            guard let current = projects.first(where: { $0.id == selected.id }),
                  includes(current, scratchRoot: scratchRoot),
                  current.workspaceRoot.utf8.elementsEqual(selected.workspaceRoot.utf8) else { return nil }
            destination = ["type": "project", "projectId": .string(selected.id),
                           "expectedWorkspaceRoot": .string(selected.workspaceRoot)]
        case .scratch:
            guard !scratch || recovery != nil, scratchRoot != nil else { return nil }
            destination = ["type": "scratch"]
        case .folder(let path):
            guard recovery != nil, let folder = HostFolder(path),
                  projects.contains(where: { $0.id == thread.projectId && $0.raw["archivedAt"] == .null }) else { return nil }
            destination = ["type": usesProjectFolder ? "project-directory" : "directory", "path": .string(folder.path)]
        }
        return [
            "threadId": .string(thread.id), "target": destination,
            "expectedSource": ["projectId": .string(thread.projectId), "workspaceRoot": .string(workspaceRoot),
                               "worktreePath": thread.worktreePath.map(JSON.string) ?? .null]
        ]
    }
}

extension ThreadSummary {
    var canChangeWorkspace: Bool {
        archivedAt == nil && raw["deletedAt"] == .null && !isRunning && activeRunId == nil && !Self.liveStatuses.contains(status) &&
            raw["pendingRuntimeRequest"] == .null && raw["lineage"]["relationshipToParent"] != "subagent" &&
            (raw["handoff"] == .null || raw["handoff"]["state"] == "failed")
    }
}

extension WorkspaceController {
    func canMoveWorkspace(_ row: ThreadSummary) -> Bool {
        canOperate && catalogReady && catalog?.supportsThreadWorkspaceMoves == true &&
            changingWorkspace == nil && row.canChangeWorkspace
    }

    func chooseThreadProject(_ thread: ThreadSummary, from presenter: UIViewController,
                             current: @escaping () -> ThreadSummary?) {
        let root = catalog?.scratchWorkspaceRoot
        guard let socketID, canMoveWorkspace(thread),
              let move = ThreadWorkspaceMove(thread, project: project(thread.projectId), scratchRoot: root),
              move.matches(current(), project: project(thread.projectId), scratchRoot: root) else { return }
        let choices = projects.filter { move.includes($0, scratchRoot: root) }
        let scratch = !move.scratch && root != nil
        let subscription = (presenter as? ChatController)?.activeSubscription
        let pick: (Project?) -> Void = { [weak self, weak presenter] selected in
            guard let self, let presenter, presenter.viewIfLoaded?.window != nil else { return }
            confirmWorkspaceMove(move, to: selected.map(ThreadWorkspaceMove.Target.project) ?? .scratch,
                                 socketID: socketID, subscription: subscription, from: presenter, current: current)
        }
        presenter.view.endEditing(true)
        if choices.isEmpty {
            if scratch { pick(nil) }
            else { presenter.reportFailure(RPCError(String(localized: "No projects yet"))) }
            return
        }
        let picker = SidebarProjects(projects: choices, mode: .move(includeScratch: scratch), selectedID: nil)
        picker.navigationItem.prompt = visibleApprovalText(moveMachineName)
        picker.onPick = pick
        presenter.present(UINavigationController(rootViewController: picker), animated: true)
    }

    private var moveMachineName: String {
        MachineInbox.name(environment, among: sessions?.machines.map(\.environment) ?? [])
    }

    func confirmWorkspaceMove(_ move: ThreadWorkspaceMove, to target: ThreadWorkspaceMove.Target,
                              socketID: Int, subscription: RPCSubscription?, from presenter: UIViewController,
                              recovery: WorkspaceFolderFailure? = nil, checkedSendID: String? = nil,
                              current: @escaping () -> ThreadSummary?) {
        let title = move.thread.title.isEmpty ? String(localized: "Untitled thread") : move.thread.title
        let destination: String
        var wholeProject = false
        switch target {
        case .project(let project): destination = project.title + "\n" + project.workspaceRoot
        case .scratch: destination = String(localized: "No project · New empty folder")
        case .folder(let path):
            wholeProject = move.usesProjectFolder
            destination = path
        }
        let subject = wholeProject ? project(move.thread.projectId)?.title ?? title : title
        let route = visibleApprovalText("\(moveMachineName) · \(subject)\n\(move.directory)\n↓\n\(destination)")
        let note = wholeProject
            ? String(localized: "All threads using this folder, including archived threads, will use the new folder and its current branch. Files stay in place.")
            : String(localized: "The conversation stays with the thread. Files stay in their current folder.")
        let button = wholeProject ? String(localized: "Change project folder") : String(localized: "Move thread")
        let alert = UIAlertController(title: wholeProject ? button : String(localized: "Move this thread?"),
                                      message: route + "\n\n" + note, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: button, style: .default) { [weak self, weak presenter] _ in
            presenter?.performAction { [weak self, weak presenter] in
                guard let self, let presenter else { return }
                let id = move.thread.id
                let changed = RPCError(String(localized: "The thread changed. Select \(button) again when the thread is idle."))
                if let recovery {
                    guard let subscription, await recovery.isMissing(on: rpc, subscription: subscription) else {
                        (presenter as? ChatController)?.checkWorkspaceAgain()
                        throw changed
                    }
                }
                let latest = try await data.lookupThread(id)
                if let chat = presenter as? ChatController {
                    guard let subscription, let detail = await data.liveThread(id, on: subscription),
                          self.chat === chat, chat.isChatVisible, chat.activeSubscription == subscription, detail.canMoveProject,
                          move.matches(detail.thread, project: project(move.thread.projectId), scratchRoot: catalog?.scratchWorkspaceRoot),
                          recovery == nil || (chat.workspaceMissing && detail.workspaceFailure == recovery) else { throw changed }
                }
                let root = catalog?.scratchWorkspaceRoot
                let source = project(move.thread.projectId)
                guard self.socketID == socketID, presenter.viewIfLoaded?.window != nil else { throw RPCSubscription.changed }
                guard canMoveWorkspace(latest), move.matches(latest, project: source, scratchRoot: root),
                      move.matches(current(), project: source, scratchRoot: root),
                      let input = move.request(to: target, projects: projects, scratchRoot: root, recovery: recovery) else { throw changed }
                let key = environment.id + "/thread/" + id
                guard offlineSends[key] == nil, let draft = ComposerDrafts.readIfValid(key),
                      draft.pendingSend?.messageID == checkedSendID, draft.queue.isEmpty,
                      !openChats.contains(where: { $0.threadID == id && $0.composer.sendBusy }) else {
                    throw ComposerProblem("Check the previous send before changing this draft.")
                }
                changingWorkspace = id
                defer { changingWorkspace = nil }
                try await rpc.moveWorkspace(input, on: socketID, subscription: subscription)
            }
        })
        presenter.present(alert, animated: true)
    }
}

private extension RPCClient {
    func moveWorkspace(_ input: JSON, on socket: Int, subscription: RPCSubscription?) async throws {
        guard connectedSocketID == socket else { throw RPCSubscription.changed }
        _ = try await call("threads.moveWorkspace", input, whileActive: subscription)
    }
}
