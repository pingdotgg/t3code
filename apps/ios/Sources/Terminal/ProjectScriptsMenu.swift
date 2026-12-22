import UIKit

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
        checkout = thread.checkout(in: chat.cwd)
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

    fileprivate func start(from sender: UIViewController, confirmed: Bool = false) async {
        guard let chat = source else { return }
        guard sender.viewIfLoaded?.window != nil,
              sender === chat ? chat.isChatVisible : chat.threadTools?.topViewController === sender else { return }
        guard isCurrent(in: chat), chat.threadTools?.isReviewingCommand != true else {
            sender.reportFailure(RPCError(String(localized: "This script changed. Choose it again.")))
            return
        }
        // With an interactive shell each line can reach a program started by a previous line.
        let multiline = script.command.utf8.contains(10)
        if !confirmed, multiline {
            let label = visibleApprovalText(script.label)
            let details = [chat.checkoutLabel, String(localized: "Each line can run a command or send input to a running program."),
                           visibleApprovalText(directory), script.command.replacingOccurrences(of: "\r\n", with: "\n")]
            let title = String(localized: "Run \(label)")
            let message = details.joined(separator: "\n\n")
            let alert = sender.paneConfirmation(title: title, message: message)
            alert.addAction(UIAlertAction(title: String(localized: "Run script"), style: .default) { [weak sender] _ in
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
