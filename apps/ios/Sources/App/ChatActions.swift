import SafariServices
import UIKit

extension ChatController {
    func tools() -> [UIMenuElement] {
        guard let workspace else { return [] }
        return workspace.menuActions([.beside, .files, .changes, .terminal, .browser, .devices, .agents, .pulls, .issues], from: self) + reviewActions()
    }

    func terminal() {
        guard let threadID else { return }
        workspace?.showTool(.terminal, from: self) {
            TerminalViewController(rpc: rpc, environment: environment, cwd: cwd,
                                   threadID: threadID, worktreePath: thread?.worktreePath)
        }
    }

    func actions() -> [UIMenuElement] {
        let settings = UIAction(title: String(localized: "Settings"), image: UIImage(systemName: "gear")) { [weak self] _ in self?.workspace?.onSettings?() }
        let find = UIAction(title: String(localized: "Find in thread"), image: UIImage(systemName: "magnifyingglass")) { [weak self] _ in
            self?.timeline.findInThread()
        }
        guard let workspace else { return [] }
        var common: [UIMenuElement] = [workspace.paletteAction(from: self), settings]
        if workspace.parent is MachinePane {
            common.insert(UIAction(title: String(localized: "Open in main column"), image: UIImage(systemName: "arrow.up.left.and.arrow.down.right")) { [weak workspace] _ in
                guard let workspace else { return }
                workspace.sessions?.select(workspace.environment.id)
            }, at: 0)
        } else if workspace.sideChat === self {
            common.insert(UIAction(title: String(localized: "Open in main column"), image: UIImage(systemName: "arrow.up.left.and.arrow.down.right")) { [weak self] _ in
                if let self { workspace.moveToMain(self) }
            }, at: 0)
        }
        if showingCache { return [find] + common }
        var threads: [UIMenuElement] = []
        if canWrite {
            threads.append(UIAction(title: String(localized: "New thread"), image: UIImage(systemName: "square.and.pencil")) { [weak self] _ in
                if let self { self.workspace?.startFreshDraft(project) }
            })
            if let thread, workspace.canStartOnSameCheckout(thread) {
                threads.append(UIAction(title: String(localized: "New thread in same checkout"), image: UIImage(systemName: "plus.square.on.square")) { [weak self] _ in
                    guard let self, let current = self.thread, current.id == thread.id else { return }
                    self.workspace?.newThreadOnSameCheckout(as: current)
                })
            }
        }
        if let thread {
            threads.append(find)
            threads.append(UIAction(title: String(localized: "Thread settings"), image: UIImage(systemName: "slider.horizontal.3")) { [weak self] _ in
                guard let self, let current = self.thread else { return }
                let settings = ThreadSettingsViewController(rpc: self.rpc, environment: self.environment, thread: current,
                    supportsAutoSettle: self.workspace?.catalog?.supportsThreadAutoSettle == true)
                self.settings = settings
                self.present(UINavigationController(rootViewController: settings), animated: true)
            })
            threads += workspace.menuActions([.copyLink], from: self)
            if workspace.catalog?.supportsHandoff == true, prompts.canMove {
                threads.append(UIAction(title: String(localized: "Move thread"), image: UIImage(systemName: "arrow.right.arrow.left")) { [weak self] _ in
                    self?.prompts.presentMove()
                })
            }
            threads.append(UIAction(title: String(localized: "Share thread"), image: UIImage(systemName: "square.and.arrow.up")) { [weak self] _ in
                self?.shareThread()
            })
            threads.append(UIAction(title: String(localized: "Related threads"), image: UIImage(systemName: "bubble.left.and.bubble.right")) { [weak self] _ in
                self?.related(thread.id)
            })
            if canWrite {
                threads.append(UIAction(title: String(localized: "Fork thread"), image: UIImage(systemName: "arrow.triangle.branch")) { [weak self] _ in
                    self?.fork(thread.id, sideChat: false)
                })
                threads.append(UIAction(title: String(localized: "Start side chat"), image: UIImage(systemName: "bubble.left")) { [weak self] _ in
                    self?.fork(thread.id, sideChat: true)
                })
                threads.append(UIAction(title: thread.isPinned ? String(localized: "Unpin") : String(localized: "Pin"), image: UIImage(systemName: thread.isPinned ? "pin.slash" : "pin")) { [weak self] _ in
                    self?.performAction { try await self?.workspace?.pin(thread, pinned: !thread.isPinned) }
                })
                threads.append(UIAction(title: String(localized: "Rename"), image: UIImage(systemName: "pencil")) { [weak self] _ in self?.rename(thread) })
                if thread.archivedAt != nil {
                    threads.append(UIAction(title: String(localized: "Unarchive"), image: UIImage(systemName: "tray.and.arrow.up")) { [weak self, commands] _ in
                        self?.performAction { try await commands.setArchived(threadID: thread.id, archived: false) }
                    })
                }
            }
        }
        return [UIMenu(options: .displayInline, children: threads)] + common
    }

    func shareThread() {
        guard let thread else { return }
        let sheet = ThreadSharingViewController(rpc: rpc, environment: environment, machine: machineName, thread: thread, data: data,
                                                guestSharingEnabled: workspace?.catalog?.guestSharingEnabled == true)
        present(UINavigationController(rootViewController: sheet), animated: true)
    }

    func browser(_ url: URL? = nil) {
        guard let threadID else { return }
        workspace?.showTool(.browser, from: self, replacing: url != nil) {
            let browser = BrowserViewController(rpc: rpc, environment: environment, threadID: threadID, initialURL: url)
            if canCompose {
                browser.onAttach = { [weak self] text, file in
                    guard let self, canCompose else { throw WorkspaceError.unavailable }
                    try composer.appendContext(text, attachments: [file])
                    workspace?.closeTool(from: self) { [weak self] in self?.composer.focus() }
                }
            }
            return browser
        }
    }

    func openURL(_ url: URL) {
        do {
            if let link = try ConversationLink(url) {
                workspace?.follow(.link(link))
                return
            }
        } catch {
            reportFailure(error)
            return
        }
        switch url.scheme?.lowercased() {
        case "https", "http":
            if BrowserAddress.isLoopback(url) {
                if environment.permissions.contains("preview:operate") {
                    browser(url)
                }
            } else if url.host != nil {
                present(SFSafariViewController(url: url), animated: true)
            }
        case "t3-file", "file":
            guard environment.permissions.contains("filesystem:read") else { return }
            let target = WorkspaceLink(url)
            files(path: target.path, line: target.line)
        case "mailto": UIApplication.shared.open(url)
        default: break
        }
    }

    func files(path: String? = nil, line: Int? = nil) {
        workspace?.showTool(.files, from: self, replacing: path != nil) {
            let files = FilesViewController(rpc: rpc, environment: environment, cwd: cwd)
            if let path { files.open(path: path, line: line) }
            return files
        }
    }

    func changes(workingTree: Bool = false) {
        workspace?.showTool(.changes, from: self, preserveStack: workingTree) {
            let controller = GitViewController(rpc: rpc, environment: environment, cwd: cwd,
                                               threadID: threadID, checkpoints: detail?.checkpoints ?? [], project: project)
            controller.isRunning = thread?.isRunning == true
            if canCompose {
                controller.onQuote = { [weak self] text in
                    guard let self else { return }
                    workspace?.closeTool(from: self) { self.insert(text) }
                }
            }
            git = controller
            return controller
        }
        if workingTree { git?.openWorkingTree() }
    }

    private func rename(_ thread: ThreadSummary) {
        let alert = UIAlertController(title: String(localized: "Rename thread"), message: nil, preferredStyle: .alert)
        alert.addTextField { $0.text = thread.title; $0.clearButtonMode = .always }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self, weak alert, commands] _ in
            guard let text = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
            self?.performAction { try await commands.rename(threadID: thread.id, title: text) }
        })
        present(alert, animated: true)
    }

    private func family(_ id: String) async throws -> [ThreadSummary] {
        let result = try await rpc.call("orchestration.getThreadFamily", ["threadId": .string(id)])
        return (result["threads"].array ?? []).compactMap(ThreadSummary.init(wire:))
    }

    private func related(_ id: String) {
        performAction { [self] in
            let threads = try await family(id)
            guard view.window != nil else { return }
            let sheet = UIAlertController(title: String(localized: "Related threads"), message: nil, preferredStyle: .actionSheet)
            for row in threads {
                let action = UIAlertAction(title: row.title, style: .default) { [weak workspace] _ in workspace?.open(row, linked: true) }
                action.isEnabled = row.id != id
                sheet.addAction(action)
            }
            sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            if let switchControl { sheet.popoverPresentationController?.sourceView = switchControl }
            else if let item = navigationItem.rightBarButtonItem { sheet.popoverPresentationController?.sourceItem = item }
            else { sheet.popoverPresentationController?.sourceView = navigationController?.navigationBar ?? view }
            present(sheet, animated: true)
        }
    }

    func startSideChat(from id: String, submission: ComposerSubmission) async throws {
        let newID = try await commands.fork(threadID: id, sideChat: true)
        guard let created = try await family(newID).first(where: { $0.id == newID }) else { throw WorkspaceError.unavailable }
        try await commands.send(thread: created, text: submission.text, selection: submission.selection,
                                attachments: submission.attachments)
        if view.window != nil { workspace?.open(created, linked: true) }
    }

    func forkAction(_ item: TimelineItem) -> UIAction? {
        guard replyFork(item) != nil else { return nil }
        return UIAction(title: String(localized: "Fork from this response"), image: UIImage(systemName: "arrow.triangle.branch")) { [weak self] _ in
            guard let self, let source = replyFork(item) else { return }
            fork(source.threadID, sideChat: false, runID: source.runID)
        }
    }

    private func replyFork(_ item: TimelineItem) -> ReplyFork? {
        guard canWrite, workspace?.connected == true, !showingCache, !composer.isRewinding,
              let detail, detail.thread.id == threadID else { return nil }
        return ReplyFork(item, detail: detail)
    }

    private func fork(_ id: String, sideChat: Bool, runID: String? = nil) {
        performAction { [self] in
            let newID = try await commands.fork(threadID: id, sideChat: sideChat, runID: runID)
            if viewIfLoaded?.window != nil { workspace?.openThread(newID, linked: true) }
        }
    }

    func updateQueue(_ button: UIButton, detail: ThreadDetail) {
        if !detail.isCached { composer.updateQueuedRuns(detail.queuedRuns) }
        button.isHidden = detail.queuedRuns.isEmpty || !canCompose
        guard !button.isHidden else { return }
        let id = detail.thread.id
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "list.number")
        config.imagePadding = 8
        config.title = String(localized: "\(detail.queuedRuns.count) queued")
        button.configuration = config
        button.isEnabled = canWrite
        var entries: [UIMenuElement] = []
        if !detail.thread.isRunning {
            entries.append(UIAction(title: String(localized: "Resume queue"), image: UIImage(systemName: "play")) { [weak self, commands] _ in
                self?.performAction { try await commands.resumeQueue(threadID: id) }
            })
        }
        for run in detail.queuedRuns {
            guard let runID = run["id"].string else { continue }
            let item = detail.queuedItems.first { $0["runId"].string == runID }
            let text = item?["text"].string ?? ""
            var actions: [UIMenuElement] = []
            if let active = detail.thread.activeRunId, detail.supportsSteer {
                actions.append(UIAction(title: String(localized: "Steer now"), image: UIImage(systemName: "arrow.turn.left.up")) { [weak self, commands] _ in
                    self?.performAction { try await commands.steerQueued(threadID: id, runID: runID, targetRunID: active) }
                })
            }
            if let item {
                actions.append(UIAction(title: String(localized: "Edit"), image: UIImage(systemName: "pencil")) { [weak self] _ in
                    self?.composer.editQueued(run: run, item: item)
                })
            }
            actions.append(UIAction(title: String(localized: "Remove"), image: UIImage(systemName: "trash"), attributes: .destructive) { [weak self, commands] _ in
                self?.performAction { try await commands.cancelQueued(threadID: id, runID: runID) }
            })
            entries.append(UIMenu(title: text.isEmpty ? String(localized: "Queued message") : String(text.prefix(80)), children: actions))
        }
        button.menu = UIMenu(children: entries)
    }

}

struct WorkspaceLink: Equatable {
    var path: String
    var line: Int?

    init(_ url: URL) {
        // A link bridged through attributed text can lose its relative path and
        // fragment in URL's accessors on iOS 27.1. Reparse the serialized link.
        let parts = URLComponents(string: url.absoluteString)
        path = parts?.path ?? ""
        if let match = path.firstMatch(of: #/:([0-9]+)(?::[0-9]+)?$/#) {
            line = Int(match.1)
            path.removeSubrange(match.range)
        } else if let fragment = parts?.fragment {
            line = Int(fragment.drop(while: { $0 == "L" }).prefix(while: \.isNumber))
        }
    }
}
