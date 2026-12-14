import SafariServices
import UIKit

extension ChatController {
    func tools() -> [UIMenuElement] {
        guard let workspace, !showingCache else { return [] }
        let filesVisible = showsFilesButton && (threadTools?.activeTool ?? .files) == .files
        var main: [UIMenuElement] = workspace.menuActions(filesVisible ? [.terminal] : [.files, .terminal], from: self)
        if let scripts = projectScriptsMenu() { main.append(scripts) }
        if canReviewChanges {
            main.append(UIAction(title: String(localized: "Uncommitted changes"), image: UIImage(named: "t3-git-compare-arrows")) { [weak self] _ in
                self?.changes(workingTree: true)
            })
        }
        if let files = replyFilesMenu(inline: false) { main.append(files) }
        let more = workspace.menuActions([.changes, .browser, .devices, .agents, .pulls, .issues], from: self)
        var items: [UIMenuElement] = main.isEmpty ? [] : [UIMenu(options: .displayInline, children: main)]
        if !more.isEmpty {
            let menu = UIMenu(title: String(localized: "Tools"), image: UIImage(named: "t3-workflow"), children: more)
            items.append(menu)
        }
        return items + reviewActions()
    }

    func terminal(restoring terminal: TerminalRestoration? = nil) {
        guard let threadID else { return }
        workspace?.showTool(.terminal, from: self) {
            TerminalViewController(rpc: rpc, environment: environment, cwd: cwd,
                                   threadID: threadID, worktreePath: thread?.worktreePath, restoringTerminal: terminal)
        }
    }

    // A full-screen tool can outlive the chat detail subscription. The shell
    // still tracks this thread's checkout while the chat is off screen.
    var checkoutSocket: Int? {
        guard let workspace, workspace.chat === self, workspace.shellReady,
              let row = workspace.snapshot.threads.first(where: { $0.id == threadID }),
              row.projectId == project.id, row.worktreePath == thread?.worktreePath,
              let current = workspace.project(row.projectId),
              (row.worktreePath ?? current.workspaceRoot).utf8.elementsEqual(cwd.utf8)
        else { return nil }
        return workspace.socketID
    }

    var terminalSocket: Int? {
        workspace?.environment.permissions.contains("terminal:operate") == true ? checkoutSocket : nil
    }

    static func terminalTarget(from reply: UIView) -> (ChatController, Int)? {
        guard reply.window != nil else { return nil }
        var responder: UIResponder? = reply
        while responder != nil && !(responder is TimelineViewController) { responder = responder?.next }
        guard let timeline = responder as? TimelineViewController, let chat = timeline.parent as? ChatController,
              chat.timeline === timeline, let socket = chat.terminalSocket,
              chat.threadTools?.isReviewingCommand != true
        else { return nil }
        return (chat, socket)
    }

    static func terminalInsertion(from reply: UIView, code: String, isCurrent: @escaping () -> Bool = { true }) -> UIAction? {
        guard TerminalInput.canInsert(code), let (chat, socket) = terminalTarget(from: reply) else { return nil }
        let directory = chat.cwd
        let thread = chat.threadID
        let title = String(localized: "Insert in Terminal…") + "\n" + chat.checkoutLabel
        return UIAction(title: title) { [weak chat] _ in
            guard let chat, chat.timeline.parent === chat,
                  chat.threadID == thread, chat.terminalSocket == socket, chat.cwd.utf8.elementsEqual(directory.utf8),
                  chat.threadTools?.isReviewingCommand != true, isCurrent() else { return }
            chat.terminal()
            (chat.threadTools?.topViewController as? TerminalViewController)?.review(code, from: chat, socket: socket)
        }
    }

    var barMenus: [UIContextMenuInteraction] {
        guard let bar = navigationController?.navigationBar, bar.topItem === navigationItem else { return [] }
        var menus: [UIContextMenuInteraction] = []
        func collect(_ view: UIView) {
            for case let interaction as UIContextMenuInteraction in view.interactions {
                menus.append(interaction)
            }
            for child in view.subviews { collect(child) }
        }
        collect(bar)
        return menus
    }

    // The cover title and the bar button both present this menu. Disable the
    // old turn's actions in place so another command cannot move under a tap.
    func expireTurnActions() {
        for interaction in barMenus {
            interaction.updateVisibleMenu { menu in
                menu.replacingChildren(menu.children.map { item in
                    guard let action = item as? UIAction,
                          action.identifier == .stopTurn || action.identifier == .pauseFollow else { return item }
                    return UIAction(title: action.title, subtitle: action.subtitle, image: action.image,
                                    attributes: .disabled) { _ in }
                })
            }
        }
    }

    func actions() -> [UIMenuElement] {
        guard let workspace else { return [] }
        var items = tools()
        if let recent = workspace.recentThreadsMenu() { items.insert(recent, at: 0) }
        if let routes = workspace.recoveryRoutes { items.insert(routes, at: 0) }
        if let warning = workspace.sidebar.warning {
            let action = UIAction(title: warning.title, subtitle: machineName,
                                  image: UIImage(systemName: "exclamationmark.triangle.fill")) { [weak self] _ in
                if let self { self.workspace?.sidebar.showPressure(from: self) }
            }
            items.insert(action, at: 0)
        }
        if canDirectTurn, let stop = composer.stopAction { items.insert(stop, at: 0) }
        if let scroll = timeline.readingAction { items.insert(scroll, at: 0) }
        let reading = workspace.menuActions([.find, .messages, .threadSettings], from: self)
        if !reading.isEmpty { items.append(UIMenu(options: .displayInline, children: reading)) }
        let common = UIMenu(options: .displayInline, children: [workspace.paletteAction(from: self)])
        if workspace.draftProject(project.id) != nil {
            items.append(UIAction(title: String(localized: "New thread"), image: UIImage(named: "t3-square-pen")) { [weak self] _ in
                if let self { self.workspace?.startFreshDraft(project) }
            })
        }
        if showingCache { return ReadAloud.controls(before: items + [common]) }
        if let action = setupRetryAction() ?? resumeAction() { items.insert(action, at: 0) }
        var threads: [UIMenuElement] = []
        if let thread {
            if workspace.canStartOnSameCheckout(thread) {
                threads.append(UIAction(title: String(localized: "New thread in same checkout"), image: UIImage(systemName: "plus.square.on.square")) { [weak self] _ in
                    guard let self, let current = self.thread, current.id == thread.id else { return }
                    self.workspace?.newThreadOnSameCheckout(as: current)
                })
            }
            threads += workspace.menuActions([.copyLink, .moveWorkspace], from: self)
            if workspace.catalog?.supportsHandoff == true, prompts.canMove {
                threads.append(UIAction(title: String(localized: "Continue on another machine"), image: UIImage(systemName: "arrow.right.arrow.left")) { [weak self] _ in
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
                if let merge = mergeBackAction() { threads.append(merge) }
                if let promote = workspace.scratchProjectAction(thread, from: self, current: { [weak self] in self?.thread }) {
                    threads.append(promote)
                }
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
        if !threads.isEmpty {
            items.append(UIMenu(title: String(localized: "Thread actions"), image: UIImage(systemName: "bubble.left"), children: threads))
        }
        return ReadAloud.controls(before: items + [common])
    }

    func shareThread() {
        guard let thread else { return }
        let sheet = ThreadSharingViewController(rpc: rpc, environment: environment, machine: machineName, thread: thread, data: data,
                                                guestSharingEnabled: workspace?.catalog?.guestSharingEnabled == true)
        presentWorkspaceSheet(sheet)
    }

    func browser(_ url: URL? = nil) {
        guard let threadID else { return }
        workspace?.showTool(.browser, from: self, replacing: url != nil) {
            let browser = BrowserViewController(rpc: rpc, environment: environment, threadID: threadID, initialURL: url)
            browser.previewEnabled = { [weak tools = threadTools] in tools?.allowsLocalPreview == true }
            if canCompose {
                browser.onAttach = { [weak tools = threadTools] text, file in
                    guard let chat = tools?.activeSource, chat.canCompose else { throw WorkspaceError.unavailable }
                    try chat.composer.appendContext(text, attachments: [file])
                    if chat.isChatVisible { chat.focusComposerIfVisible() }
                    else { chat.workspace?.closeTool(from: chat) { [weak chat] in chat?.composer.focus() } }
                }
            }
            return browser
        }
    }

    private func openLoopback(_ url: URL) {
        guard let workspace, workspace.chat === self, threadID != nil,
              workspace.availableActions(for: self).contains(.browser) else { return }
        guard let target = LocalPreviewTarget(url.absoluteString), workspace.catalogReady,
              workspace.catalog?.previewTunnelEnabled == true, environment.permissions.contains("terminal:operate") else {
            if environment.permissions.contains("preview:operate") { browser(url) }
            else { reportFailure(WorkspaceError.unavailable) }
            return
        }
        workspace.showTool(.browser, from: self, replacing: true) {
            let reader = LocalPreviewViewController(target, environment: environment, rpc: rpc)
            reader.previewEnabled = { [weak tools = threadTools] in tools?.allowsLocalPreview == true }
            if environment.permissions.contains("preview:operate") {
                reader.openOnHost = { [weak tools = threadTools, weak reader] address in
                    guard let tools, tools.topViewController === reader, let chat = tools.activeSource,
                          chat.environment.permissions.contains("preview:operate") else { return }
                    chat.browser(address)
                }
            }
            return reader
        }
    }

    func replyFilesMenu(inline: Bool = true) -> UIMenu? {
        guard let threadID, workspace?.availableActions(for: self).contains(.files) == true else { return nil }
        let directory = cwd
        let branch = thread?.branch
        let browser = WorkspaceFiles(rpc: rpc, environment: environment, cwd: directory)
        var seen = Set<Data>()
        var actions: [UIAction] = []
        for url in timeline.visibleFileLinks {
            let target = WorkspaceLink(url)
            let path = browser.relativePath(target.path)
            guard CheckoutPath.clipboardPaths(target.path, in: directory)?.relative != nil,
                  !path.contains(where: \.isNewline) else { continue }
            let label = path + (target.line.map { ":\($0)" } ?? "")
            guard seen.insert(Data(label.utf8)).inserted else { continue }
            let name = (path as NSString).lastPathComponent + (target.line.map { ":\($0)" } ?? "")
            let folder = (path as NSString).deletingLastPathComponent
            actions.append(UIAction(title: visibleApprovalText(name),
                                    subtitle: folder.isEmpty ? nil : visibleApprovalText(folder), image: UIImage(named: "t3-file")) { [weak self] _ in
                guard let self, self.threadID == threadID, workspace?.chat === self,
                      cwd.utf8.elementsEqual(directory.utf8), thread?.branch == branch,
                      workspace?.availableActions(for: self).contains(.files) == true else { return }
                files(path: path, line: target.line)
            })
        }
        guard !actions.isEmpty else { return nil }
        return UIMenu(title: String(localized: "Files in view"), image: UIImage(named: "t3-files"),
                      options: inline && actions.count <= 3 ? .displayInline : [], children: actions)
    }

    func fileMenu(_ url: URL) -> UIMenu? {
        guard url.scheme == "t3-file" || url.scheme == "file", url.host?.isEmpty != false,
              environment.permissions.contains("filesystem:read") else { return nil }
        let link = WorkspaceLink(url)
        let directory = cwd
        guard let paths = CheckoutPath.clipboardPaths(link.path, in: directory) else { return nil }
        func copy(_ label: String, _ path: String) -> UIAction {
            UIAction(title: label, image: UIImage(systemName: "doc.on.doc")) { _ in UIPasteboard.general.string = path }
        }
        var actions = [copy(String(localized: "Copy full path"), paths.full)]
        if let relative = paths.relative {
            actions.append(copy(String(localized: "Copy relative path"), relative))
        }
        actions.append(UIAction(title: String(localized: "Open in File Viewer"), image: UIImage(named: "t3-files")) { [weak self] _ in
            guard let self, workspace?.chat === self, cwd.utf8.elementsEqual(directory.utf8) else { return }
            openURL(url)
        })
        if let relative = paths.relative, !showingCache {
            actions.append(UIAction(title: String(localized: "Save or share"), image: UIImage(systemName: "square.and.arrow.up")) { [weak self] _ in
                guard let self, workspace?.chat === self, cwd.utf8.elementsEqual(directory.utf8) else { return }
                let files = WorkspaceFiles(rpc: rpc, environment: environment, cwd: directory)
                performAction { [weak self] in
                    let name = paths.full.split { $0 == "/" || $0 == "\\" }.last.map(String.init) ?? relative
                    let asset = try await AttachmentPreview.download(files.resource(path: relative), name: name, mime: nil, rpc: files.rpc)
                    guard let self, workspace?.chat === self, isChatVisible,
                          cwd.utf8.elementsEqual(directory.utf8), presentedViewController == nil else { return }
                    asset.share(from: self, anchor: nil)
                }
            })
        }
        return UIMenu(title: paths.full, children: actions)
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
                openLoopback(url)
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

    func diagnosticActions(in text: String, from page: UIViewController,
                           folderHint: TerminalLocation.FolderHint, isCurrent: @escaping () -> Bool) -> [UIMenuElement] {
        let locations = TerminalLocation.visible(in: text, cwd: cwd)
        let actions = diagnosticActions(for: locations, from: page, folderHint: folderHint, isCurrent: isCurrent)
        return actions.isEmpty ? [] : [UIMenu(title: checkoutLabel, options: .displayInline, children: actions)]
    }

    func diagnosticActions(for locations: [TerminalLocation], from page: UIViewController,
                           folderHint: TerminalLocation.FolderHint,
                           isCurrent: @escaping () -> Bool) -> [UIAction] {
        guard !locations.isEmpty, let workspace, let socket = workspace.socketID, let thread, CheckoutPath.root(cwd) != nil,
              workspace.availableActions(for: self).contains(.files) else { return [] }
        let destination = checkoutLabel
        let files = WorkspaceFiles(rpc: rpc, environment: environment, cwd: cwd)
        let checkout = thread.queueCheckout(in: cwd)
        let id = thread.id
        // A directory search can finish after a switch, reconnect or checkout change.
        let current = { [weak self] () -> ChatController? in
            guard let self, let workspace = self.workspace, workspace.chat === self, workspace.socketID == socket,
                  threadID == id, cwd.utf8.elementsEqual(files.cwd.utf8), self.thread?.queueCheckout(in: cwd) == checkout,
                  workspace.availableActions(for: self).contains(.files), isCurrent() else { return nil }
            return self
        }
        return locations.map { location in
            let file = (location.path as NSString).lastPathComponent
            let folder = (location.path as NSString).deletingLastPathComponent
            let position = String(location.line) + (location.column.map { ":\($0.number)" } ?? "")
            let label = "\(file) · \(position)"
            func open(_ path: String, title: String, subtitle: String) -> UIAction {
                UIAction(title: title, subtitle: subtitle, image: UIImage(systemName: "doc")) { [weak page] _ in
                    guard let chat = current() else { return }
                    page?.viewIfLoaded?.endEditing(true)
                    chat.files(path: path, line: location.line, column: location.column)
                }
            }
            if location.absolute {
                return open(location.path, title: file, subtitle: folder.isEmpty ? position : "\(position) · \(folder)")
            }

            // A relative diagnostic belongs to the command that printed it. Name the proposed
            // location before the tap, even if the prompt now reports the checkout root.
            let root = CheckoutPath.folderName(files.cwd)
            let target: String
            switch folderHint {
            case .nested(let directory): target = visibleApprovalText(root + "/" + directory + "/" + location.path)
            case .checkout: target = visibleApprovalText(root + "/" + location.path)
            case .unknown: target = String(localized: "Search in \(visibleApprovalText(root))")
            }
            return UIAction(title: String(localized: "Open \(label)"), subtitle: target,
                            image: UIImage(systemName: "doc.text.magnifyingglass")) { [weak page] _ in
                guard let page, page.presentedViewController == nil, current() != nil else { return }
                page.viewIfLoaded?.endEditing(true)
                let picker = FileActionList(title: label)
                // Give a slow host a cancellable search. A fast exact match needs no sheet.
                let loading = Task { @MainActor [weak page] in
                    try? await Task.sleep(for: .milliseconds(250))
                    guard !Task.isCancelled, let page, page.presentedViewController == nil, current() != nil else { return false }
                    picker.contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
                    page.presentWorkspaceSheet(picker)
                    return true
                }
                Task { @MainActor [weak page] in
                    let result = try? await files.list(directory: "", query: location.path, contents: false)
                    loading.cancel()
                    let presented = await loading.value
                    guard let page, let chat = current() else {
                        if presented { picker.dismiss(animated: true) }
                        return
                    }
                    guard presented || page.presentedViewController == nil else { return }
                    var paths = (result?.entries ?? []).compactMap { entry in
                        !entry.folder && location.matches(entry.path) ? entry.path : nil
                    }
                    if !presented, folderHint == .checkout, result?.truncated == false, paths.count == 1,
                       paths[0].utf8.elementsEqual(location.path.utf8) {
                        chat.files(path: paths[0], line: location.line, column: location.column)
                        return
                    }
                    let hint: String?
                    switch folderHint {
                    case .checkout: hint = nil
                    case .nested(let directory):
                        let candidate = directory + "/" + location.path
                        if let i = paths.firstIndex(where: { $0.utf8.elementsEqual(candidate.utf8) }), i > 0 {
                            paths.insert(paths.remove(at: i), at: 0)
                        }
                        hint = String(localized: "Shell folder · \(visibleApprovalText(directory))")
                    case .unknown:
                        hint = String(localized: "Check the folder. The command may have run outside this checkout.")
                    }
                    // Keep the first differing folder visible even when paths share a long prefix.
                    var shared = ""
                    if paths.count > 1 {
                        let prefix = paths.dropFirst().reduce(paths[0]) { $0.commonPrefix(with: $1, options: .literal) }
                        if let slash = prefix.lastIndex(of: "/") { shared = String(prefix[...slash]) }
                    }
                    var actions = paths.map { path in
                        let directory = (String(path.dropFirst(shared.count)) as NSString).deletingLastPathComponent
                        if directory.isEmpty { return open(path, title: "./" + file, subtitle: position) }
                        return open(path, title: directory, subtitle: label)
                    }
                    if actions.isEmpty || result?.truncated == true {
                        let detail: String
                        if result?.truncated == true {
                            detail = String(localized: "Only the first results are shown. Refine your search to see more.")
                        } else {
                            detail = result == nil ? String(localized: "Couldn’t load files") : String(localized: "No matches")
                        }
                        actions.append(UIAction(title: String(localized: "Files"), subtitle: detail,
                                                image: UIImage(systemName: "folder")) { _ in current()?.files() })
                    }
                    let heading = shared.isEmpty ? destination : "\(destination) / \(shared.dropLast())"
                    picker.show(actions, in: [heading, hint].compactMap { $0 }.joined(separator: "\n")) { current() != nil }
                    if !presented { page.presentWorkspaceSheet(picker) }
                }
            }
        }
    }

    func files(path: String? = nil, line: Int? = nil, column: DiagnosticColumn? = nil) {
        if let path, threadTools?.followFile(path, line: line, column: column, from: self) == true { return }
        workspace?.showTool(.files, from: self, replacing: path != nil) {
            let files = FilesViewController(rpc: rpc, environment: environment, cwd: cwd)
            if let path { files.open(path: path, line: line, column: column) }
            return files
        }
    }

    func changes(workingTree: Bool = false) {
        workspace?.showTool(.changes, from: self) {
            let controller = GitViewController(rpc: rpc, environment: environment, cwd: cwd,
                                               threadID: threadID, checkpoints: detail?.checkpoints ?? [], project: project)
            git = controller
            return controller
        }
        if workingTree { git?.openWorkingTree() }
    }

    private func rename(_ thread: ThreadSummary) {
        workspace?.renameThread(thread, from: self)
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
            if let item = navigationItem.rightBarButtonItem { sheet.popoverPresentationController?.sourceItem = item }
            else { sheet.popoverPresentationController?.sourceView = navigationController?.navigationBar ?? view }
            present(sheet, animated: true)
        }
    }

    func startSideChat(from id: String, submission: ComposerSubmission) async throws {
        guard let commands = liveCommands, canCompose, threadID == id, workspace?.chat === self, isChatVisible
        else { throw RPCSubscription.changed }
        guard try queueCheckout() == submission.checkout else {
            throw ComposerProblem("The workspace changed. Check it before sending.")
        }
        try composer.validateSelection(submission.selection)
        let newID = try await commands.fork(threadID: id, sideChat: true)
        guard let created = try await family(newID).first(where: { $0.id == newID }) else { throw WorkspaceError.unavailable }
        guard activeSubscription == commands.subscription, canCompose, threadID == id, workspace?.chat === self, isChatVisible
        else { throw RPCSubscription.changed }
        let checkout = created.queueCheckout(in: created.worktreePath ?? project.workspaceRoot)
        guard try queueCheckout() == submission.checkout, checkout == submission.checkout else {
            throw ComposerProblem("The workspace changed. Check it before sending.")
        }
        try composer.validateSelection(submission.selection)
        try await commands.send(thread: created, text: submission.text, selection: submission.selection,
                                attachments: submission.attachments, context: submission.context, checkout: .guarded(checkout))
        if workspace?.chat === self, isChatVisible, threadID == id { workspace?.open(created, linked: true) }
    }

    func forkAction(_ item: TimelineItem, at index: Int) -> UIAction? {
        guard replyFork(item, at: index) != nil else { return nil }
        return UIAction(title: String(localized: "Fork from this response"), image: UIImage(systemName: "arrow.triangle.branch")) { [weak self] _ in
            guard let self, let source = replyFork(item) else { return }
            fork(source.threadID, sideChat: false, runID: source.runID)
        }
    }

    private func replyFork(_ item: TimelineItem, at index: Int? = nil) -> ReplyFork? {
        guard canWrite, workspace?.connected == true, !showingCache, !composer.isRewinding,
              let detail, detail.thread.id == threadID else { return nil }
        return ReplyFork(item, detail: detail, at: index)
    }

    private func fork(_ id: String, sideChat: Bool, runID: String? = nil) {
        performAction { [self] in
            let newID = try await commands.fork(threadID: id, sideChat: sideChat, runID: runID)
            if viewIfLoaded?.window != nil { workspace?.openThread(newID, linked: true) }
        }
    }

    private func mergeBackAction() -> UIAction? {
        guard canCompose, !composer.isRewinding, let subscription = activeSubscription, let detail,
              let merge = ThreadMergeBack(detail), merge.source == threadID else { return nil }
        let title = String(localized: "Merge back to source")
        return UIAction(title: title, subtitle: String(localized: "Bring this thread's latest turn into its source"),
                        image: UIImage(systemName: "arrow.triangle.merge"), attributes: mergingBack ? .disabled : []) { [weak self] _ in
            self?.performAction { [weak self] in
                guard let self, !mergingBack else { return }
                mergingBack = true
                defer { mergingBack = false }
                guard let latest = await data.liveThread(merge.source, on: subscription),
                      activeSubscription == subscription else { throw RPCSubscription.changed }
                guard workspace?.chat === self, isChatVisible, threadID == merge.source else { return }
                guard canCompose, !composer.isRewinding, ThreadMergeBack(latest) == merge else {
                    throw RPCError(String(localized: "The thread changed. Select \(title) again when the thread is idle."))
                }
                _ = try await rpc.call("orchestration.dispatchCommand", merge.command, whileActive: subscription)
                guard workspace?.chat === self, isChatVisible, activeSubscription == subscription else { return }
                workspace?.openThread(merge.target)
            }
        }
    }

    func retryAction(_ item: TimelineItem) -> UIAction? {
        guard let runID = item.runId, canCompose else { return nil }
        if item.raw["type"] == "run_interrupt_result" || item.raw["failure"]["class"] == "usage_limit",
           detail?.resumableRunID == runID, let resume = resumeAction() { return resume }
        if item.isPreparationStep || item.isPreparationFailure || item.raw["type"] == "run_interrupt_result" {
            return setupRetryAction(for: runID)
        }
        guard let subscription = activeSubscription, let prompt = detail?.retryPrompt(for: item) else { return nil }
        return UIAction(title: String(localized: "Restore draft"), image: UIImage(systemName: "arrow.uturn.backward"),
                        identifier: .restoreDraft) { [weak self] _ in
            Task { [weak self] in
                await self?.composer.retry(item, prompt: prompt, on: subscription)
            }
        }
    }

    func setupRetryAction(for runID: String? = nil) -> UIAction? {
        guard canCompose, !composer.isRewinding, let commands = liveCommands, let detail,
              let target = detail.retryableSetup(for: runID) else { return nil }
        let id = detail.thread.id
        return UIAction(title: String(localized: "Retry setup"), image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in
            guard let self, canCompose, !composer.isRewinding, activeSubscription == commands.subscription,
                  threadID == id, self.detail?.retryableSetup(for: runID) == target else { return }
            performAction { try await commands.retryPreparation(threadID: id, runID: target) }
        }
    }

    private static let resumeIdentifier = UIAction.Identifier("thread.resume")

    private func resumeAction() -> UIAction? {
        guard canCompose, !workspaceMissing, workspace?.canOperate == true, !composer.isRewinding, composer.editingQueuedRunID == nil,
              let subscription = activeSubscription, let detail, let target = ThreadResume(detail) else { return nil }
        let directory = cwd
        let title = target.held.isEmpty ? String(localized: "Resume") : String(localized: "Resume and continue queue")
        return UIAction(title: title, image: UIImage(systemName: "play"), identifier: Self.resumeIdentifier,
                        attributes: resumingRunID == nil ? [] : .disabled) { [weak self] _ in
            self?.performAction { [weak self] in
                guard let self, resumingRunID == nil, threadID == target.threadID,
                      activeSubscription == subscription, let commands = liveCommands else { return }
                guard let selection = composer.selection else { throw WorkspaceError.noModel }
                resumingRunID = target.runID
                refreshComposer()
                defer { resumingRunID = nil; refreshComposer() }
                guard let latest = await data.liveThread(target.threadID, on: subscription),
                      activeSubscription == subscription else { throw RPCSubscription.changed }
                guard workspace?.chat === self, isChatVisible else { return }
                guard canCompose, !workspaceMissing, workspace?.canOperate == true, !composer.isRewinding,
                      cwd.utf8.elementsEqual(directory.utf8),
                      composer.editingQueuedRunID == nil, composer.pendingSend == nil, !composer.queuedForDelivery,
                      composer.selection == selection, ThreadResume(latest) == target else {
                    throw RPCError(String(localized: "The thread changed. Select \(title) again when the thread is idle."))
                }
                try composer.validateSelection(selection)
                guard workspace?.catalogReady == true, let catalog = workspace?.catalog else { throw RPCSubscription.changed }
                guard catalog.supportsGuardedReplies, catalog.supportsQueuePreconditions, catalog.supportsQueueCheckout else {
                    throw RPCError(String(localized: "Update the host to resume this thread safely."))
                }
                // Resume releases the queue atomically. A separate queue.resume could undo a later Stop.
                do {
                    try await commands.resume(detail: latest, directory: directory, runID: target.runID, selection: selection)
                } catch let error as RPCError where error.detail["rejected"] == true && error.detail["reason"] == "checkout" {
                    showCheckoutChange(latest, .resume(latest.rewindRuns[target.runID]), directory: directory, on: subscription)
                }
            }
        }
    }

    enum CheckoutAction {
        case send(JSON, active: JSON? = nil), queue(JSON?, active: JSON? = nil), resume(JSON?)

        func original(in detail: ThreadDetail, directory: String) -> JSON {
            let displayed = detail.thread.queueCheckout(in: directory)
            let held = detail.queuedRuns.filter { $0["queueHeld"] == true }
            let candidates: [JSON]
            let fallback: JSON
            switch self {
            case let .send(submitted, active):
                candidates = [active].compactMap { $0 }
                fallback = submitted
            case let .queue(run, active):
                candidates = run == nil ? held : [run, active].compactMap { $0 }
                fallback = displayed
            case let .resume(run):
                candidates = [run].compactMap { $0 } + held
                fallback = displayed
            }
            // Steering must also match the checkout in which the active turn began.
            return candidates.lazy.map { run in
                run["expectedCheckout"] == .null ? run["resumeCheckout"] : run["expectedCheckout"]
            }.first { $0["directory"].string != nil && $0 != fallback } ?? fallback
        }
    }

    func showCheckoutChange(_ detail: ThreadDetail, _ action: CheckoutAction, directory: String, on subscription: RPCSubscription) {
        let thread = detail.thread
        guard workspace?.chat === self, isChatVisible, threadID == thread.id, activeSubscription == subscription else { return }
        let title: String
        let origin = action.original(in: detail, directory: directory)
        let restore: String
        switch action {
        case .send:
            title = String(localized: "Message not sent")
            restore = String(localized: "Restore the original checkout, then try again.")
        case .queue:
            title = String(localized: "Queue paused")
            restore = String(localized: "Restore the original checkout, then try again.")
        case .resume:
            title = String(localized: "Couldn’t resume this thread")
            restore = String(localized: "Restore the original checkout, then tap Resume.")
        }
        let originalFolder = origin["directory"].string ?? directory
        let originalBranch = origin["branch"].string
        func canInspect(_ chat: ChatController) -> Bool {
            chat.workspace?.chat === chat && chat.isChatVisible && chat.activeSubscription == subscription &&
                chat.threadID == thread.id && chat.project.id == thread.projectId && chat.cwd.utf8.elementsEqual(directory.utf8) &&
                chat.environment.permissions.contains("orchestration:read")
        }
        let folder = visibleApprovalText("\(machineName)\n\(originalFolder)")
        let required = originalBranch.map { String(localized: "Requires branch \(visibleApprovalText($0))") }
            ?? String(localized: "No saved branch")
        let moved = directory.utf8.elementsEqual(originalFolder.utf8) ? nil : visibleApprovalText(directory)
        let message = [folder, moved, restore].compactMap { $0 }.joined(separator: "\n\n")
        let inspect = canInspect(self)
        let canOpen = inspect && workspace?.availableActions(for: self).contains(.changes) == true
        let alert = paneConfirmation(title: title + "\n" + required, message: message,
                                     cancel: canOpen ? String(localized: "Cancel") : String(localized: "OK"))
        if canOpen {
            alert.addAction(UIAlertAction(title: String(localized: "Open Changes"), style: .default) { [weak self] _ in
                guard let self, canInspect(self), workspace?.availableActions(for: self).contains(.changes) == true else { return }
                workspace?.runTool(.changes, from: self)
            })
        }
        present(alert, animated: true)
        guard inspect else { return }
        // Thread metadata can change with the branch. Read Git independently of both snapshots.
        Task { [weak self, weak alert, rpc, project] in
            let status = try? await rpc.checkoutStatus(in: directory, project: project, worktreePath: thread.worktreePath,
                                                       whileActive: subscription)
            guard let self, let alert else { return }
            let available = canInspect(self)
            if canOpen { alert.actions.last?.isEnabled = available }
            var current: String?
            if available, let status {
                if let branch = status["refName"].string {
                    current = String(localized: "Current branch \(visibleApprovalText(branch))")
                    if branch == originalBranch {
                        alert.title = [title, current].compactMap { $0 }.joined(separator: "\n")
                        let check = String(localized: "The host could not verify the original checkout. Check the folder and the branch before trying again.")
                        alert.message = [folder, moved, check].compactMap { $0 }.joined(separator: "\n\n")
                        return
                    }
                } else if let isRepo = status["isRepo"].bool {
                    current = isRepo ? String(localized: "Detached HEAD") : String(localized: "No repository")
                }
            }
            if let current { alert.title = [title, required, current].joined(separator: "\n") }
        }
    }

    func updateQueue(_ button: UIButton, detail: ThreadDetail) {
        let live = liveCommands != nil
        if live { composer.updateQueuedRuns(detail.queuedRuns, items: detail.queuedItems) }
        let resume = detail.queuedRuns.isEmpty ? resumeAction() : nil
        if !live || !canCompose || resumingRunID != nil { button.contextMenuInteraction?.dismissMenu() }
        button.isHidden = !canCompose || (detail.queuedRuns.isEmpty && resume == nil)
        button.isEnabled = live && resumingRunID == nil
        guard !button.isHidden else { return }
        var config = UIButton.Configuration.plain()
        let held = detail.queuedRuns.contains { $0["queueHeld"] == true }
        config.image = resume?.image ?? UIImage(systemName: held ? "pause.circle" : "list.number")
        config.imagePadding = 8
        if held {
            config.title = String(localized: "Paused · \(detail.queuedRuns.count) queued")
        } else {
            config.title = resume?.title ?? String(localized: "\(detail.queuedRuns.count) queued")
        }
        button.configuration = config
        if let resume {
            button.menu = nil
            button.showsMenuAsPrimaryAction = false
            button.addAction(resume, for: .touchUpInside)
            return
        }
        if button.menu == nil {
            button.removeAction(identifiedBy: Self.resumeIdentifier, for: .touchUpInside)
            button.showsMenuAsPrimaryAction = true
            button.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
                done(self?.queueActions() ?? [])
            }])
        }
    }

    private func queueActions() -> [UIMenuElement] {
        guard canCompose, let commands = liveCommands, let detail else { return [] }
        let id = detail.thread.id
        let canStart = !workspaceMissing && !composer.isRewinding && detail.canStartQueuedRun
        let displayedSequence = detail.sequence
        let checkout = detail.thread.queueCheckout(in: cwd)
        var entries: [UIMenuElement] = []
        if let action = setupRetryAction() ?? resumeAction() {
            entries.append(action)
        } else if canStart, detail.resumableRunID == nil, composer.editingQueuedRunID == nil,
                  detail.queuedRuns.contains(where: { $0["queueHeld"] == true }) {
            entries.append(UIAction(title: String(localized: "Resume queue"), image: UIImage(systemName: "play")) { [weak self, commands] _ in
                self?.startQueue(commands, threadID: id, sequence: displayedSequence, checkout: checkout)
            })
        }
        let guarded = workspace?.catalogReady == true && workspace?.catalog?.supportsQueuePreconditions == true
        if !guarded, workspace?.catalogReady == true {
            entries.append(UIAction(title: String(localized: "Update the host to change queued messages."),
                                    attributes: .disabled) { _ in })
        }
        for run in detail.queuedRuns {
            guard let runID = run["id"].string else { continue }
            let item = detail.queuedItems.first { $0["runId"].string == runID }
            let (text, sender) = MessageSender.userMessage(item ?? .null)
            let files = item?["attachments"].array ?? []
            let title = text.isEmpty ? (files.first?["name"].string ?? String(localized: "Queued message")) : String(text.prefix(80))
            let byline = sender.map { $0.header(threadTitle: $0.source.flatMap(senderTitle)).title }
            let names = files.prefix(2).compactMap { $0["name"].string }.joined(separator: ", ")
            let subtitle = [byline, names.isEmpty || names == title ? nil : names].compactMap { $0 }.joined(separator: " · ")
            func menu(_ actions: [UIMenuElement]) -> UIMenu {
                let menu = UIMenu(title: title, options: detail.queuedRuns.count == 1 ? .displayInline : [], children: actions)
                if !subtitle.isEmpty { menu.subtitle = subtitle }
                return menu
            }
            guard guarded, let item, let revision = QueuedMessageRevision(item) else {
                let copy = UIAction(title: String(localized: "Copy message"), image: UIImage(systemName: "doc.on.doc"),
                                    attributes: text.isEmpty ? .disabled : []) { _ in UIPasteboard.general.string = text }
                entries.append(menu([copy]))
                continue
            }
            let editing = composer.editingQueuedRunID == runID
            // An action can arrive just as a remote edit dismisses the menu.
            let current = { [weak self] () throws -> ChatController in
                guard let self, self.canCompose, self.threadID == id, self.activeSubscription == commands.subscription,
                      self.workspace?.catalogReady == true, self.workspace?.catalog?.supportsQueuePreconditions == true,
                      self.detail?.containsQueued(run, item: item) == true else {
                    throw RPCError(String(localized: "The chat changed. Select the message again."))
                }
                return self
            }
            var actions: [UIMenuElement] = []
            if canStart, composer.editingQueuedRunID == nil, workspace?.catalog?.supportsSingleQueuedStart == true {
                actions.append(UIAction(title: String(localized: "Send now"), image: UIImage(systemName: "arrow.up.circle")) { [weak self] _ in
                    self?.startQueue(commands, threadID: id, sequence: displayedSequence, checkout: checkout, run: run, item: item)
                })
            } else if !editing, !workspaceMissing, let active = detail.thread.activeRunId, detail.canPromote(run),
                      detail.activeCompactionCommand || run["guardQueuedStart"] != true || workspace?.catalog?.supportsGuardedSteer == true {
                let skips = detail.activeCompactionCommand
                let title = skips ? String(localized: "Skip compaction and send") : String(localized: "Steer now")
                actions.append(UIAction(title: title, image: UIImage(systemName: "arrow.turn.left.up")) { [weak self] _ in
                    self?.performAction {
                        let chat = try current()
                        guard !chat.workspaceMissing, let fresh = chat.detail, fresh.thread.activeRunId == active, fresh.canPromote(run),
                              fresh.activeCompactionCommand == skips, chat.composer.editingQueuedRunID != runID else {
                            throw RPCError(String(localized: "The chat changed. Select the message again."))
                        }
                        guard skips || run["guardQueuedStart"] != true || chat.workspace?.catalog?.supportsGuardedSteer == true,
                              let subscription = commands.subscription else { throw RPCSubscription.changed }
                        do {
                            try await commands.steerQueued(threadID: id, runID: runID, targetRunID: active, revision: revision)
                        } catch let error as RPCError where error.detail["rejected"] == true && error.detail["reason"] == "checkout" {
                            chat.showCheckoutChange(fresh, .queue(run, active: skips ? nil : fresh.rewindRuns[active]),
                                                    directory: chat.cwd, on: subscription)
                        }
                    }
                })
            }
            if !files.isEmpty {
                let previews = files.compactMap { file -> UIAction? in
                    guard let name = file["name"].string else { return nil }
                    return UIAction(title: name, image: UIImage(systemName: "paperclip")) { [weak self] _ in
                        self?.performAction {
                            let chat = try current()
                            chat.composer.onOpenAttachment?(file, files)
                        }
                    }
                }
                if !previews.isEmpty { actions.append(UIMenu(options: .displayInline, children: previews)) }
            }
            if !editing, item["context"]["guest"] == .null {
                actions.append(UIAction(title: String(localized: "Edit"), image: UIImage(systemName: "pencil")) { [weak self] _ in
                    self?.performAction { try current().composer.editQueued(run: run, item: item) }
                })
            }
            actions.append(UIAction(title: String(localized: "Remove"), image: UIImage(systemName: "trash"), attributes: .destructive) { [weak self, commands] _ in
                self?.performAction {
                    _ = try current()
                    try await commands.cancelQueued(threadID: id, runID: runID, revision: revision)
                }
            })
            entries.append(menu(actions))
        }
        return entries
    }

    private func startQueue(_ commands: ChatCommands, threadID id: String, sequence: Int, checkout: JSON,
                            run: JSON? = nil, item: JSON? = nil) {
        performAction { [weak self] in
            guard let self, threadID == id, let subscription = activeSubscription, subscription == commands.subscription else { return }
            let directory = cwd
            // The directory can be restored without a thread event. Only recheck a reported failure.
            if let row = workspace?.snapshot.threads.first(where: { $0.id == id }),
               row.raw["lastErrorCode"] == "t3_workspace_missing", environment.permissions.contains("filesystem:read"),
               let metadata = try? await rpc.call("filesystem.getMetadata", ["paths": [.string(directory)]], whileActive: commands.subscription),
               metadata["entries"][0]["kind"] != "directory" {
                throw RPCError(row.raw["lastError"].string ?? WorkspaceError.unavailable.localizedDescription)
            }
            let changed = RPCError(String(localized: "The chat changed. Select the message again."))
            guard canCompose, !workspaceMissing, !composer.isRewinding, threadID == id, activeSubscription == commands.subscription,
                  directory.utf8.elementsEqual(cwd.utf8), let detail, detail.canStartQueuedRun,
                  checkout == detail.thread.queueCheckout(in: directory) else { throw changed }
            guard workspace?.catalogReady == true, workspace?.catalog?.supportsQueuePreconditions == true,
                  workspace?.catalog?.supportsQueueCheckout == true else {
                throw RPCError(String(localized: "Update the host to change queued messages."))
            }
            do {
                guard composer.editingQueuedRunID == nil else { throw changed }
                if let run {
                    guard let runID = run["id"].string, workspace?.catalog?.supportsSingleQueuedStart == true,
                          detail.containsQueued(run, item: item), let revision = item.flatMap(QueuedMessageRevision.init) else { throw changed }
                    try await commands.startQueued(threadID: id, runID: runID, revision: revision, checkout: checkout)
                } else {
                    guard detail.resumableRunID == nil, detail.sequence == sequence,
                          detail.queuedRuns.contains(where: { $0["queueHeld"] == true }) else { throw changed }
                    try await commands.resumeQueue(threadID: id, sequence: sequence, checkout: checkout)
                }
            } catch let error as RPCError where error.detail["rejected"] == true && error.detail["reason"] == "checkout" {
                showCheckoutChange(detail, .queue(run), directory: directory, on: subscription)
            }
        }
    }
}

extension WorkspaceController {
    func scratchProjectAction(_ thread: ThreadSummary, from presenter: UIViewController,
                              current: @escaping () -> ThreadSummary?) -> UIAction? {
        guard let socketID, let folder = scratchFolder(for: thread) else { return nil }
        let chat = presenter as? ChatController
        let subscription = chat?.activeSubscription
        if let chat, subscription == nil || !chat.canCompose || chat.composer.isRewinding { return nil }
        let enabled = changingWorkspace == nil && (chat?.detail?.canMoveProject ?? !thread.isRunning)
        let title = String(localized: "Turn into project")
        return UIAction(title: title, image: UIImage(systemName: "folder.badge.plus"),
                        attributes: enabled ? [] : .disabled) { [weak self, weak presenter] _ in
            presenter?.performAction { [weak self, weak presenter] in
                guard let self, let presenter, changingWorkspace == nil else { return }
                changingWorkspace = thread.id
                defer { changingWorkspace = nil }
                let latest: ThreadSummary
                if let subscription {
                    guard let detail = await data.liveThread(thread.id, on: subscription),
                          let chat = presenter as? ChatController, chat.activeSubscription == subscription else {
                        throw RPCSubscription.changed
                    }
                    guard self.chat === chat, chat.isChatVisible else { return }
                    guard chat.canCompose, !chat.composer.isRewinding, detail.canMoveProject else {
                        throw WorkspaceError.unavailable
                    }
                    latest = detail.thread
                } else {
                    latest = try await data.lookupThread(thread.id)
                }
                guard presenter.viewIfLoaded?.window != nil, self.socketID == socketID else { throw RPCSubscription.changed }
                guard let row = current(), row.id == thread.id, row.projectId == thread.projectId,
                      row.worktreePath?.utf8.elementsEqual(folder.utf8) == true,
                      latest.id == thread.id, latest.projectId == thread.projectId, !latest.isRunning,
                      scratchFolder(for: latest)?.utf8.elementsEqual(folder.utf8) == true else {
                    throw RPCError(String(localized: "The thread changed. Select \(title) again when the thread is idle."))
                }
                UIImpactFeedbackGenerator(style: .light, view: presenter.view).impactOccurred()
                try await rpc.promoteScratchThread(thread.id, on: socketID, subscription: subscription)
            }
        }
    }

    private func scratchFolder(for thread: ThreadSummary) -> String? {
        guard canOperate, catalogReady, let catalog, catalog.supportsProjectFromScratch,
              let project = project(thread.projectId), project.isScratch(root: catalog.scratchWorkspaceRoot),
              let folder = thread.worktreePath, !folder.isEmpty else { return nil }
        return folder
    }
}

private extension RPCClient {
    func promoteScratchThread(_ id: String, on socket: Int, subscription: RPCSubscription?) async throws {
        guard connectedSocketID == socket else { throw RPCSubscription.changed }
        _ = try await call("projects.createFromThread", ["threadId": .string(id)], whileActive: subscription)
    }
}

struct ThreadResume: Equatable {
    let threadID: String
    let runID: String
    let held: [JSON]
    private let messages: [JSON]
    private let project: String
    private let worktree: String?
    private let branch: String?
    private let model: JSON?
    private let runtime: String
    private let interaction: String

    init?(_ detail: ThreadDetail) {
        guard let id = detail.resumableRunID, detail.pendingRequests.isEmpty, detail.canStartQueuedRun,
              detail.retryableSetup(for: id) == nil else { return nil }
        threadID = detail.thread.id
        runID = id
        held = detail.queuedRuns.filter { $0["queueHeld"] == true }
        messages = held.isEmpty ? [] : detail.queuedItems
        project = detail.thread.projectId
        worktree = detail.thread.worktreePath
        branch = detail.thread.branch
        model = detail.thread.modelSelection
        runtime = detail.thread.runtimeMode
        interaction = detail.thread.interactionMode
    }
}

extension ThreadDetail {
    func retryPrompt(for failure: TimelineItem) -> TimelineItem? {
        guard !isCached, failure.status == "failed", failure.raw["threadId"].string == thread.id,
              let runID = failure.runId, let node = failure.raw["nodeId"].string,
              let end = items.firstIndex(of: failure) else { return nil }
        // A Restart keeps its run ID. Its input belongs to a new root node.
        let run = rewindRuns[runID]
        let message = run?["rootNodeId"].string == node ? run?["userMessageId"].string : nil
        return items[..<end].last { item in
            guard item.kind == .user, item.sender == nil, item.runId == runID,
                  item.raw["threadId"].string == thread.id, item.raw["nodeId"].string == node else { return false }
            if let message { return item.raw["messageId"].string == message }
            return item.raw["providerTurnId"] == .null
        }
    }

    var canMoveProject: Bool {
        !isCached && pendingRequests.isEmpty && !rewindRuns.values.contains {
            ThreadSummary.liveStatuses.contains($0["status"].string ?? "")
        }
    }

    private func needsPreparedCheckout(_ run: JSON) -> Bool {
        let strategy = run["workspacePreparation"]
        return strategy["type"] == "worktree" || (strategy["type"] == "root" && strategy["expectedBranch"].string != nil)
    }

    private var canStartRun: Bool {
        !isCached && !thread.isRunning && thread.activeRunId == nil && thread.archivedAt == nil && thread.raw["deletedAt"] == .null
    }

    func containsQueued(_ run: JSON, item: JSON?) -> Bool {
        queuedRuns.contains(run) && queuedItems.first { $0["runId"] == run["id"] } == item
    }

    func canPromote(_ run: JSON) -> Bool {
        // Skipping /compact starts a separate turn. Steering would bypass checks made at that start.
        if activeCompactionCommand { return true }
        guard supportsSteer, run["expectedCheckout"] == .null,
              run["freshContext"] != true, run["outputSchema"] == .null else { return false }
        guard let item = queuedItems.first(where: { $0["runId"] == run["id"] }),
              item["attachments"].array?.isEmpty != false, let text = item["text"].string else { return true }
        return SlashInput.commandName(in: text) == nil
    }

    var canStartQueuedRun: Bool {
        // Failed setup must not send a queued message in a different checkout.
        canStartRun && (thread.worktreePath != nil || !rewindRuns.values.contains { run in
            needsPreparedCheckout(run) && run["startedAt"] == .null &&
                (run["status"] == "failed" || run["status"] == "interrupted")
        })
    }

    func retryableSetup(for runID: String? = nil) -> String? {
        guard canStartRun else { return nil }
        // The thread menu must not offer an old setup error after later turns have run.
        let target = runID ?? rewindRuns.lazy.filter { $0.value["status"] != "queued" }
            .max { ($0.value["ordinal"].int ?? 0) < ($1.value["ordinal"].int ?? 0) }?.key
        guard let id = target, let run = rewindRuns[id], run["workspacePreparation"] != .null else { return nil }
        if run["status"] == "failed",
           items.contains(where: { $0.runId == id && $0.status == "failed" && $0.isPreparationFailure }) { return id }
        if run["status"] == "interrupted", run["startedAt"] == .null, needsPreparedCheckout(run),
           items.contains(where: { $0.runId == id && $0.status == "interrupted" && $0.isPreparationStep }) { return id }
        return nil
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
