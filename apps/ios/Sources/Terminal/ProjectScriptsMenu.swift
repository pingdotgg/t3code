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
    private weak var source: ChatController?
    private let threadID: String
    private let directory: String
    private let branch: String?

    init?(_ script: TerminalScript, from chat: ChatController) {
        guard script.input != nil, let thread = chat.thread, let socket = chat.terminalSocket else { return nil }
        self.script = script
        self.socket = socket
        source = chat
        threadID = thread.id
        directory = chat.cwd
        branch = thread.branch
    }

    func isCurrent(in chat: ChatController?) -> Bool {
        guard let chat, source === chat, chat.terminalSocket == socket, chat.threadID == threadID,
              chat.cwd.utf8.elementsEqual(directory.utf8), chat.thread?.branch == branch,
              let (project, catalog) = chat.scriptSource,
              let row = chat.workspace?.snapshot.threads.first(where: { $0.id == threadID }),
              row.branch == branch else { return false }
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
        if let name = status?["refName"].string {
            current = String(localized: "Current branch \(visibleApprovalText(name))")
        } else if let isRepo = status?["isRepo"].bool, status?.object?["refName"] == .null {
            current = isRepo ? String(localized: "Detached HEAD") : String(localized: "No repository")
        } else {
            current = String(localized: "Couldn’t load changes")
        }
        return [visibleApprovalText(script.label), required, current].joined(separator: "\n")
    }

    fileprivate func start(from sender: UIViewController, reviewLines: Bool = true) {
        guard let chat = source, sender.viewIfLoaded?.window != nil,
              sender === chat ? chat.isChatVisible : chat.threadTools?.topViewController === sender else { return }
        guard isCurrent(in: chat), chat.threadTools?.isReviewingCommand != true else {
            sender.reportFailure(RPCError(String(localized: "This script changed. Choose it again.")))
            return
        }
        // With an interactive shell each line can reach a program started by a previous line.
        if reviewLines, script.command.utf8.contains(10) {
            let label = visibleApprovalText(script.label)
            let destination = visibleApprovalText("\(chat.machineName)\n\(directory)")
            let warning = String(localized: "Each line can run a command or send input to a running program.")
            let lines = script.command.replacingOccurrences(of: "\r\n", with: "\n")
            let alert = UIAlertController(title: String(localized: "Run \(label)"),
                                          message: "\(warning)\n\n\(destination)\n\n\(lines)", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: String(localized: "Run script"), style: .default) { [weak sender] _ in
                if let sender { start(from: sender, reviewLines: false) }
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
        let sender: UIViewController = terminal ?? self
        var items = catalog.scripts(for: project).compactMap { value -> UIAction? in
            guard let script = TerminalScript(value, project: project) else { return nil }
            let run = TerminalScriptRun(script, from: self)
            let enabled = run != nil && threadTools?.isReviewingCommand != true
            let label = visibleApprovalText(script.label)
            let subtitle = script.input == nil ? String(localized: "Use visible text and line breaks only.") : script.command
            return UIAction(title: label, subtitle: subtitle, image: UIImage(systemName: script.symbol),
                            attributes: enabled ? [] : .disabled) { [weak sender] _ in
                if let sender { run?.start(from: sender) }
            }
        }
        if items.isEmpty {
            guard terminal != nil else { return nil }
            items.append(UIAction(title: String(localized: "No project scripts"), attributes: .disabled) { _ in })
        }
        return UIMenu(title: String(localized: "Run script"), image: UIImage(systemName: "play"),
                      options: terminal == nil ? [] : .displayInline, children: items)
    }
}
