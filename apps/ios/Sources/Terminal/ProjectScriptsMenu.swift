import UIKit

extension RPCClient {
    func checkoutStatus(in directory: String, project: Project, worktreePath: String?,
                        whileActive subscription: RPCSubscription) async throws -> JSON? {
        if let worktreePath {
            guard directory.utf8.elementsEqual(worktreePath.utf8) else { return nil }
            // A task folder can be a plain directory. The host verifies its registered primary checkout.
            let result = try await call("workspace.taskFolder", [
                "worktreePath": .string(directory), "includeCheckoutBranch": true
            ], whileActive: subscription)
            guard let folder = result.object?["taskFolder"] else { return nil }
            if folder != .null {
                guard folder["projectId"].string == project.id,
                      folder["projectRoot"].string?.utf8.elementsEqual(project.workspaceRoot.utf8) == true,
                      folder["projectPath"].string?.utf8.elementsEqual(directory.utf8) == true,
                      let branch = result["checkoutBranch"].string, !branch.isEmpty else { return nil }
                return ["isRepo": true, "refName": .string(branch)]
            }
        }
        return try await call("vcs.refreshStatus", ["cwd": .string(directory), "localOnly": true],
                              whileActive: subscription)
    }
}

// A script menu can outlive its checkout, and opening the terminal can outlive the menu.
@MainActor
struct TerminalScriptRun {
    let script: TerminalScript
    let socket: Int
    let checkout: JSON
    private weak var source: ChatController?
    private let threadID: String
    private let directory: String
    private var branch: String? { checkout["branch"].string }

    init?(_ script: TerminalScript, from chat: ChatController) {
        guard script.input != nil, let thread = chat.thread, let socket = chat.terminalSocket else { return nil }
        self.script = script
        self.socket = socket
        source = chat
        threadID = thread.id
        directory = chat.cwd
        checkout = thread.queueCheckout(in: chat.cwd)
    }

    func isCurrent(in chat: ChatController?) -> Bool {
        guard let chat, source === chat, chat.terminalSocket == socket, chat.threadID == threadID,
              chat.cwd.utf8.elementsEqual(directory.utf8),
              (chat.thread?.branch ?? "").utf8.elementsEqual((branch ?? "").utf8),
              let (project, catalog) = chat.scriptSource,
              let row = chat.workspace?.snapshot.threads.first(where: { $0.id == threadID }),
              (row.branch ?? "").utf8.elementsEqual((branch ?? "").utf8) else { return false }
        return script.isCurrent(in: project, catalog: catalog)
    }

    func matchesCheckout(_ status: JSON) -> Bool {
        guard let isRepo = status["isRepo"].bool, let ref = status.object?["refName"] else { return false }
        guard let branch else { return ref == .null }
        return isRepo && ref.string?.utf8.elementsEqual(branch.utf8) == true
    }

    func checkoutWarning(_ status: JSON?) -> String {
        let required = branch.map { String(localized: "Requires branch \(visibleApprovalText($0))") }
            ?? String(localized: "No saved branch")
        let current: String
        if let status, matchesCheckout(status) {
            // A sibling can change while the project's own branch stays put.
            current = String(localized: "The checkout changed. Check each repository before running the script again.")
        } else if let name = status?["refName"].string {
            current = String(localized: "Current branch \(visibleApprovalText(name))")
        } else if let isRepo = status?["isRepo"].bool, status?.object?["refName"] == .null {
            current = isRepo ? String(localized: "Detached HEAD") : String(localized: "No repository")
        } else {
            current = String(localized: "Couldn’t load changes")
        }
        return [visibleApprovalText(script.label), required, current].joined(separator: "\n")
    }

    private typealias Draft = (directory: String, path: String)

    private func unsavedFile(in chat: ChatController) async -> Draft? {
        guard chat.environment.permissions.contains("filesystem:read") else { return nil }
        // A live editor can be ahead of its recovery write.
        if let file = chat.threadTools?.draftFile, file.hasUnsavedText, let location = file.restorationLocation { return location }
        let environment = chat.environment.id
        if let path = await FileEdits.shared.unsavedPath(environment: environment, cwd: directory) {
            return (directory, path)
        }
        let inWorktree = checkout["worktreePath"] != .null
        let tracked = chat.project.raw["trackedFolders"].array ?? []
        guard inWorktree || !tracked.isEmpty,
              !(await FileEdits.shared.recoveryKeys(environment: environment)).isEmpty else { return nil }
        var folder: JSON = .null
        if inWorktree {
            let response = try? await chat.rpc.call("workspace.taskFolder", ["worktreePath": .string(directory)], on: socket)
            folder = response?["taskFolder"] ?? .null
            guard folder["projectId"].string == chat.project.id,
                  folder["projectRoot"].string?.utf8.elementsEqual(chat.project.workspaceRoot.utf8) == true,
                  folder["projectPath"].string?.utf8.elementsEqual(directory.utf8) == true else { return nil }
        }
        for repo in GitRepository.tracked(tracked, inWorktree: inWorktree, taskFolder: folder) {
            if let path = await FileEdits.shared.unsavedPath(environment: environment, cwd: repo.path) {
                return (repo.path, path)
            }
        }
        return nil
    }

    private func resume(_ draft: Draft) {
        guard let chat = source, isCurrent(in: chat), let workspace = chat.workspace,
              workspace.availableActions(for: chat).contains(.files) else { return }
        if let tools = chat.threadTools, let editor = tools.draftFile,
           editor.resumeIfEditing(path: draft.path, cwd: draft.directory),
           tools.revealEditor(editor, from: chat) { return }
        if draft.directory.utf8.elementsEqual(directory.utf8) {
            workspace.resumeEditor(path: draft.path, from: chat)
        } else {
            workspace.showTool(.files, from: chat, replacing: true) {
                let files = FilesViewController(rpc: chat.rpc, environment: chat.environment, cwd: directory)
                files.prepareSource(in: draft.directory, path: draft.path, line: nil, edit: true)
                return files
            }
        }
    }

    fileprivate func start(from sender: UIViewController, confirmed: Bool = false) async {
        guard let chat = source else { return }
        let draft = confirmed ? nil : await unsavedFile(in: chat)
        guard sender.viewIfLoaded?.window != nil,
              sender === chat ? chat.isChatVisible : chat.threadTools?.topViewController === sender else { return }
        guard isCurrent(in: chat), chat.threadTools?.isReviewingCommand != true else {
            sender.reportFailure(RPCError(String(localized: "This script changed. Choose it again.")))
            return
        }
        // With an interactive shell each line can reach a program started by a previous line.
        let multiline = script.command.utf8.contains(10)
        if !confirmed, draft != nil || multiline {
            let label = visibleApprovalText(script.label)
            var details = [chat.checkoutLabel]
            if draft != nil { details.append(String(localized: "Edits on this device won’t be included.")) }
            if multiline {
                details.append(String(localized: "Each line can run a command or send input to a running program."))
                details.append(visibleApprovalText(directory))
                details.append(script.command.replacingOccurrences(of: "\r\n", with: "\n"))
            }
            let title = draft == nil ? String(localized: "Run \(label)") : String(localized: "Scripts use saved files") + "\n" + label
            let inPane = chat.workspace?.canShowInspector == true && !multiline
            let message = details.joined(separator: "\n\n")
            let alert = UIAlertController(title: inPane ? title + "\n" + message : title,
                                          message: inPane ? nil : message,
                                          preferredStyle: inPane ? .actionSheet : .alert)
            if let popover = alert.popoverPresentationController, let bar = sender.navigationController?.navigationBar ?? sender.view {
                popover.sourceView = bar
                popover.sourceRect = CGRect(x: bar.bounds.midX, y: bar.bounds.maxY, width: 1, height: 1)
                popover.permittedArrowDirections = .up
            }
            if let draft {
                let path = visibleApprovalText(draft.path)
                alert.addAction(UIAlertAction(title: String(localized: "Resume editing \(path)"), style: .default) { _ in resume(draft) })
            }
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            let run = draft == nil ? String(localized: "Run script") : String(localized: "Run saved files")
            alert.addAction(UIAlertAction(title: run, style: .default) { [weak sender] _ in
                if let sender { Task { await start(from: sender, confirmed: true) } }
            })
            sender.present(alert, animated: true)
            return
        }
        if sender === chat { chat.terminal() }
        (chat.threadTools?.topViewController as? TerminalViewController)?.run(self)
    }
}

extension ChatController {
    fileprivate var scriptSource: (Project, ProviderCatalog)? {
        guard let workspace, workspace.chat === self, let threadID, !showingCache,
              workspace.shellReady, workspace.catalogReady, workspace.changingWorkspace != threadID,
              let catalog = workspace.catalog, let project = workspace.project(self.project.id),
              thread?.projectId == project.id, !project.workspaceRoot.isEmpty else { return nil }
        return (project, catalog)
    }

    func projectScriptsMenu(in terminal: TerminalViewController? = nil) -> UIMenu? {
        guard let (project, catalog) = scriptSource,
              let permissions = workspace?.environment.permissions,
              !permissions.isDisjoint(with: ["terminal:read", "terminal:operate"]) else { return nil }
        if let page = threadTools?.terminal, let tab = page.unconfirmedScriptTab {
            let check = UIAction(title: tab, subtitle: String(localized: "Delivery unconfirmed"),
                                 image: UIImage(systemName: "exclamationmark.triangle")) { [weak self, weak page] _ in
                guard let self, let page, threadTools?.terminal === page, page.unconfirmedScriptTab != nil else { return }
                self.terminal()
                page.revealUnconfirmedScript()
            }
            return UIMenu(title: String(localized: "Run script"), image: UIImage(systemName: "play"),
                          options: terminal == nil ? [] : .displayInline, children: [check])
        }
        let sender: UIViewController = terminal ?? self
        var items = catalog.scripts(for: project).compactMap { value -> UIAction? in
            guard let script = TerminalScript(value, project: project) else { return nil }
            let run = TerminalScriptRun(script, from: self)
            let enabled = run != nil && threadTools?.isReviewingCommand != true
            let label = visibleApprovalText(script.label)
            let subtitle = script.input == nil ? String(localized: "Use visible text and line breaks only.") : script.command
            return UIAction(title: label, subtitle: subtitle, image: UIImage(systemName: script.symbol),
                            attributes: enabled ? [] : .disabled) { [weak sender] _ in
                if let sender { Task { await run?.start(from: sender) } }
            }
        }
        if items.isEmpty {
            guard terminal != nil else { return nil }
            items.append(UIAction(title: String(localized: "No project scripts"), attributes: .disabled) { _ in })
        }
        let location = [project.title, thread?.branch].compactMap { $0 }.joined(separator: " · ")
        let heading = terminal == nil ? String(localized: "Run script") : String(localized: "Run script") + " · " + visibleApprovalText(location)
        return UIMenu(title: heading, image: UIImage(systemName: "play"),
                      options: terminal == nil ? [] : .displayInline, children: items)
    }
}
