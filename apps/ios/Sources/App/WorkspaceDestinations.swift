import UIKit

struct ThreadDestination {
    let id: String
    var alternate: String?
    var text: String?
    var search: (query: String, messageID: String?)?
    var citationMessageID: String?
    var linked = false
    var fromWidget = false
}

enum WorkspaceRoute {
    case compose, recent(host: String, id: String), thread(ThreadDestination)
    case link(ConversationLink), sharedItem(UUID)

    var isLinked: Bool {
        switch self {
        case .thread(let destination): destination.linked
        case .link: true
        case .compose, .recent, .sharedItem: false
        }
    }
}

extension WorkspaceController {
    var availableActions: [WorkspaceAction] { availableActions(for: chat) }

    func availableActions(for chat: ChatController?) -> [WorkspaceAction] {
        let scopes = environment.permissions
        let live = connected && !showingCache
        let liveChat = live && chat != nil && chat?.showingCache != true
        let hasThread = chat?.threadID != nil
        return WorkspaceAction.allCases.filter { action in
            switch action {
            case .newThread: return inbox != nil || sidebar.canDraft
            case .newProject: return canOperate
            case .triage: return canOperate && catalog?.supportsTriage == true
            case .find, .messages, .copyLink: return hasThread
            case .threadSettings: return liveChat && chat?.thread != nil && chat?.isChatVisible == true
            case .moveWorkspace:
                guard let chat, chat.activeSubscription != nil, let row = chat.thread,
                      chat.detail?.queuedRuns.isEmpty == true, chat.detail?.pendingRequests.isEmpty == true else { return false }
                return canMoveWorkspace(row)
            case .files: return liveChat && scopes.contains("filesystem:read")
            case .changes: return liveChat && scopes.contains("orchestration:read")
            case .terminal: return liveChat && hasThread && !scopes.isDisjoint(with: ["terminal:read", "terminal:operate"])
            case .browser, .devices: return liveChat && hasThread && scopes.contains("orchestration:read")
            case .output: return chat?.threadTools?.output != nil
            case .agents: return liveChat && hasThread && scopes.contains("orchestration:read")
            case .pulls, .issues, .workflows, .schedules: return live && scopes.contains("orchestration:read")
            case .usage: return live && scopes.contains("diagnostics:read")
            case .sharedItems: return SharedItemsController.available
            case .sidebar: return !isCollapsed || chat != nil
            case .settings, .machines, .nextMachine, .search, .openLink: return true
            }
        }
    }

    func menuActions(_ options: [WorkspaceAction], from source: ChatController? = nil) -> [UIAction] {
        let fromChat = source != nil
        let available = availableActions(for: source ?? chat)
        return options.filter { available.contains($0) }.map { action in
            let label = action.label
            return UIAction(title: label.title, image: UIImage.workspaceIcon(label.symbol)) { [weak self, weak source] _ in
                guard let self, !fromChat || source != nil else { return }
                run(action, from: source ?? chat)
            }
        }
    }

    private func copyLink(_ source: ChatController?) {
        guard let id = source?.threadID, let url = ThreadLinks.hosted(environmentID: environment.id, threadID: id) else { return }
        UIPasteboard.general.string = url.absoluteString
        UIImpactFeedbackGenerator(style: .light, view: view).impactOccurred()
    }

    func paletteAction(from source: ChatController? = nil) -> UIAction {
        let fromChat = source != nil
        return UIAction(title: String(localized: "Command palette"), image: UIImage(systemName: "command")) { [weak self, weak source] _ in
            guard let self, !fromChat || source != nil else { return }
            presentPalette(from: source ?? chat)
        }
    }

    func updateWorkspaceButtons() {
        inbox?.updateButtons()
        let actions = menuActions(WorkspaceToolbar().visible)
        sidebar.workspaceButtons = SidebarToolbar.items(actions)
    }

    func destinations(workspaceTools: [UIMenuElement]? = nil) -> UIMenu {
        let customize = UIAction(title: String(localized: "Customize toolbar"), image: UIImage(systemName: "slider.horizontal.3")) { [weak self] _ in
            let editor = WorkspaceToolbarController(style: .insetGrouped)
            editor.onChange = { [weak self] in self?.updateWorkspaceButtons() }
            self?.presentWorkspaceSheet(editor)
        }
        let review = workspaceTools ?? menuActions([.pulls, .issues, .triage, .workflows, .schedules, .usage])
        var groups: [UIMenuElement] = [
            UIMenu(options: .displayInline, children: [paletteAction()] + menuActions([.settings])),
            UIMenu(options: .displayInline, children: menuActions([.openLink, .sharedItems]))
        ]
        if let recent = recentThreadsMenu() { groups.insert(recent, at: 1) }
        if !review.isEmpty {
            groups.append(UIMenu(title: String(localized: "Workspace tools"), image: UIImage(named: "t3-workflow"), children: review))
        }
        groups.append(customize)
        return UIMenu(children: groups)
    }

    var recentChatID: RecentChatID? {
        guard let chat else { return nil }
        return RecentChatID(machine: environment.id, target: .init(chat))
    }

    // Keep only a route after dropping a stack. The file store owns the text and caret.
    struct RecentFile {
        let id = UUID()
        let project: String
        let context: ThreadTools.Context
        let path: String
    }

    func rememberFile(in tools: ThreadTools, project: String) {
        guard let context = tools.context, case .draft(let id) = context.target,
              sessions?.recentThreads.contains(.init(machine: environment.id, target: context.target)) == true,
              let draft = ComposerDrafts.readIfValid(id), !draft.hasUnsentWork,
              let path = tools.draftFile?.draftFileKey?.path(in: environment.id, cwd: context.directory) else { return }
        recentFiles[id] = RecentFile(project: project, context: context, path: path)
    }

    @objc func fileDraftChanged(_ note: Notification) {
        guard !recentFiles.isEmpty, let removed = note.object as? FileEdits.Key else { return }
        recentFiles = recentFiles.filter { _, file in
            removed.path(in: environment.id, cwd: file.context.directory)?.utf8.elementsEqual(file.path.utf8) != true
        }
    }

    func recentDraft(_ id: String) -> SavedDraft? {
        guard let draft = ComposerDrafts.readIfValid(id) else { return nil }
        let tools = retainedTools.first { $0.context?.target == .draft(id) }
        let saved = tools == nil ? recentFiles[id] : nil
        let projectID = tools.flatMap { retainedProject(for: $0) } ?? saved?.project
        var file: String?
        if let projectID, let project = project(projectID), let context = tools?.context ?? saved?.context,
           context == .init(target: .draft(id), directory: draft.workspace?["worktreePath"].string ?? project.workspaceRoot) {
            file = tools?.draftFile?.recentFilePath ?? saved?.path
        }
        guard draft.hasUnsentWork || file != nil else { return nil }
        return SavedDraft.read(id, environmentID: environment.id, value: draft, file: file)
    }

    // Only show the clock once a saved ID resolves to a visible, openable thread.
    // The header lays out during streaming, so keep the lookup off that path.
    func refreshThreadHistory() {
        guard let sessions else { return }
        let ids = sessions.recentThreads.filter {
            guard case .thread = $0.target else { return false }
            return $0.machine == environment.id
        }
        let visible = Set(recentThreads(ids).map(\.id))
        guard visible != visibleRecentThreads else { return }
        visibleRecentThreads = visible
        sessions.active?.visibleWorkspace.chat?.viewIfLoaded?.setNeedsLayout()
    }

    var hasThreadHistory: Bool {
        guard let sessions else { return false }
        let current = recentChatID
        return sessions.recentThreads.contains { id in
            guard id != current else { return false }
            if case .draft = id.target { return true }
            return sessions.machine(id.machine)?.visibleRecentThreads.contains(id) == true
        }
    }

    private var otherThreads: [RecentChatID] {
        let current = recentChatID
        return sessions?.recentThreads.filter { $0 != current } ?? []
    }

    private struct RecentChat {
        enum Content: Equatable {
            case thread(ThreadSummary)
            case draft(SidebarDraft, UUID?)

            func matches(_ other: Self) -> Bool {
                // A thread can update. A discarded draft slot can belong to another editor.
                if case .thread = self, case .thread = other { return true }
                return self == other
            }
        }

        let id: RecentChatID
        let content: Content
        let project: Project
        let context: ThreadTools.Context
    }

    private func availableProject(for thread: ThreadSummary, in shell: ShellSnapshot) -> Project? {
        guard receivedShell, environment.permissions.contains("orchestration:read"), thread.archivedAt == nil,
              !shell.isCached || sidebar.canOpenCachedThread(thread.id, in: shell),
              let project = project(thread.projectId), project.raw["archivedAt"] == .null else { return nil }
        return project
    }

    private func recentThreads(_ ids: [RecentChatID], includeHidden: Bool = false) -> [RecentChat] {
        var rows: [RecentChatID: RecentChat] = [:]
        for (host, group) in Dictionary(grouping: ids, by: \.machine) {
            guard let machine = sessions?.machine(host), machine.receivedShell,
                  machine.environment.permissions.contains("orchestration:read") else { continue }
            let shell = machine.sidebar.displayedShell
            var wanted = Set<String>()
            for id in group {
                switch id.target {
                case .thread(let thread): wanted.insert(thread)
                case .draft(let key):
                    guard machine.sidebar.canDraft, let draft = machine.recentDraft(key),
                          case .project(let projectID, _) = draft.preview.target,
                          let project = machine.project(projectID), project.raw["archivedAt"] == .null,
                          shell.projects.contains(where: { $0.id == projectID && $0.raw["archivedAt"] == .null }) else { continue }
                    let context = ThreadTools.Context(target: id.target, directory: draft.worktreePath ?? project.workspaceRoot)
                    let tools = machine.retainedTools.first { $0.context == context }
                    let owner = tools?.recentID ?? machine.recentFiles[key]?.id
                    rows[id] = RecentChat(id: id, content: .draft(draft.preview, owner),
                                          project: project, context: context)
                }
            }
            guard !wanted.isEmpty else { continue }
            let matches: [ThreadSummary]
            if wanted.count == 1, let id = wanted.first {
                matches = shell.threads.first { $0.id == id }.map { [$0] } ?? []
            } else {
                matches = shell.threads.filter { wanted.contains($0.id) }
            }
            for thread in includeHidden ? matches : machine.sidebar.visibleThreads(matches) {
                guard let project = machine.availableProject(for: thread, in: shell) else { continue }
                let id = RecentChatID(machine: host, target: .thread(thread.id))
                rows[id] = RecentChat(id: id, content: .thread(thread), project: project,
                                      context: .init(target: id.target, directory: thread.worktreePath ?? project.workspaceRoot))
            }
        }
        return ids.compactMap { rows[$0] }
    }

    func recentThreadsMenu() -> UIMenu? {
        guard let sessions else { return nil }
        let hosts = sessions.machines.map(\.environment)
        let items = recentThreads(otherThreads).compactMap { row -> UIAction? in
            guard let machine = sessions.machine(row.id.machine) else { return nil }
            let name = MachineInbox.name(machine.environment, among: hosts)
            let folder = row.context.directory.split { $0 == "/" || $0 == "\\" }.last.map(String.init) ?? row.project.title
            let project = row.project.title.isEmpty ? folder : row.project.title
            let offline = machine.sidebar.displayedShell.isCached
            let title: String, status: String?, draft: Bool, checkout: String, path: String?, symbol: String
            switch row.content {
            case .draft(let preview, _):
                title = preview.title
                status = offline ? String(localized: "Offline") : nil
                draft = true
                checkout = preview.checkout ?? folder
                path = nil
                symbol = "square.and.pencil"
            case .thread(let thread):
                title = thread.title.isEmpty ? String(localized: "Untitled thread") : thread.title
                status = offline ? String(localized: "Offline") : thread.sidebarState(at: Date()).appearance.label
                checkout = thread.branch ?? folder
                let tools = machine.retainedTools.first { $0.context == row.context }
                draft = machine.sidebar.hasReplyDraft(thread.id) || tools?.draftFile != nil
                let file = tools?.viewControllers.last { $0 is SourceFileViewController || $0 is FilesViewController }
                path = (file as? SourceFileViewController)?.recentFilePath
                symbol = tools?.selected?.label.symbol ?? "bubble.left"
            }
            let detail = [name, project, status, draft ? String(localized: "Draft") : nil,
                          checkout == project || checkout == title ? nil : checkout, path]
                .compactMap { $0 }.joined(separator: " · ")
            return UIAction(title: title, subtitle: detail, image: UIImage.workspaceIcon(symbol)) { [weak self] _ in
                self?.openRecent(row)
            }
        }
        guard !items.isEmpty else { return nil }
        return UIMenu(title: String(localized: "Recent threads"), image: UIImage(systemName: "clock.arrow.circlepath"), children: items)
    }

    var previousThreadKey: UIKeyCommand? {
        guard hasThreadHistory else { return nil }
        return UIKeyCommand(title: String(localized: "Previous thread"), action: #selector(previousThread),
                            input: "p", modifierFlags: [.command, .shift])
    }

    @objc func previousThread() {
        guard sessions?.active?.visibleWorkspace === self else { return }
        for id in otherThreads {
            guard let row = recentThreads([id]).first else { continue }
            if id.machine == environment.id { showRecent(row.content) }
            else { switchToRecent(row) }
            return
        }
        showThreadList()
    }

    private func openRecent(_ row: RecentChat) {
        // A menu can outlive a tag change, a disconnect or a move to another checkout.
        guard let sessions, sessions.active?.visibleWorkspace === self, sessions.recentThreads.contains(row.id) else { return }
        guard let latest = currentRecent(row) else { return }
        if environment.id == row.id.machine { showRecent(latest.content) }
        else { switchToRecent(latest) }
    }

    private func currentRecent(_ row: RecentChat) -> RecentChat? {
        guard let latest = recentThreads([row.id]).first, latest.project.id == row.project.id,
              latest.context == row.context, latest.content.matches(row.content) else {
            reportFailure(RPCError(String(localized: "This thread is no longer available.")))
            return nil
        }
        return latest
    }

    private func switchToRecent(_ row: RecentChat) {
        guard let sessions, let target = sessions.machine(row.id.machine) else { return }
        // Start the selected reply while UIKit moves the inbox between machines.
        let incoming: ChatController?
        if case .thread(let thread) = row.content, target.shellReady {
            incoming = target.prepareChat(thread, in: row.project)
        } else { incoming = nil }
        let show = {
            sessions.select(row.id.machine) { machine in
                guard machine === target, sessions.active === machine, sessions.machine(row.id.machine) === machine,
                      let latest = machine.currentRecent(row) else { return }
                machine.showRecent(latest.content, prepared: incoming)
            }
        }
        // A switch across machines replaces the window root, including the inbox.
        if let window = viewIfLoaded?.window, window.rootViewController === self, presentedViewController == nil {
            UIView.transition(with: window, duration: 0.18, options: [.transitionCrossDissolve, .allowAnimatedContent]) {
                UIView.performWithoutAnimation {
                    show()
                    window.layoutIfNeeded()
                }
            }
        } else {
            show()
        }
    }

    private func showRecent(_ content: RecentChat.Content, prepared: ChatController? = nil) {
        switch content {
        case .thread(let thread): guard let page = open(thread, prepared: prepared), page === chat else { return }
        case .draft(let preview, _):
            // The clock can beat the debounced update to the sidebar's draft index.
            ComposerDrafts.persist()
            openDraft(preview.id)
            guard chat?.draftID == preview.id else { return }
        }
        if let recentChatID { threadList.revealSelection(recentChatID) }
    }

    func showPalette() {
        presentPalette(from: chat)
    }

    // A parent checkout can see a nested project's draft. Leave the editor, its
    // comparison and its save destination together in the conversation that owns it.
    func offerEditorThread(_ editor: SourceFileViewController, from reader: SourceFileViewController) -> Bool {
        guard let source = reader.navigationController as? ThreadTools, let fileID = editor.editingFileID,
              let owner = retainedTools.first(where: { $0 !== source && $0.tool(containing: editor) != nil }),
              let context = owner.context,
              let project = retainedProject(for: owner), reader.presentedViewController == nil else { return false }
        let id = RecentChatID(machine: environment.id, target: context.target)
        func destination() -> RecentChat.Content? {
            guard sessions?.active?.visibleWorkspace === self, sessions?.machine(environment.id) === self, source.activeSource != nil,
                  source.topViewController === reader, reader.viewIfLoaded?.window != nil,
                  editor.editingFileID == fileID, owner.tool(containing: editor) != nil,
                  owner.viewIfLoaded?.window == nil, owner.presentedViewController == nil,
                  owner.context == context, retainedProject(for: owner) == project,
                  let row = recentThreads([id], includeHidden: true).first,
                  row.context == context, row.project.id == project else { return nil }
            return row.content
        }
        guard let row = destination() else { return false }
        // Tags filter discovery, but an existing editor can still return to its owner.
        let title: String?
        switch row {
        case .thread(let thread):
            title = sidebar.visibleThreads([thread]).isEmpty ? nil :
                (thread.title.isEmpty ? String(localized: "Untitled thread") : thread.title)
        case .draft(let draft, _):
            title = draft.title == editor.recentFilePath ? String(localized: "Draft") : draft.title
        }
        let folder = context.directory.split { $0 == "/" || $0 == "\\" }.last.map(String.init) ?? context.directory
        let detail = [title, "\(source.machineName(for: environment)) · \(folder)", editor.recentFilePath]
            .compactMap { $0 }.joined(separator: "\n")
        let alert = reader.paneConfirmation(title: String(localized: "This file is already open for editing."),
                                      message: detail)
        alert.addAction(UIAlertAction(title: String(localized: "Open thread"), style: .default) { [weak alert] _ in
            let resume = {
                guard let current = destination(), current.matches(row) else {
                    self.reportFailure(RPCError(String(localized: "This thread is no longer available.")))
                    return
                }
                self.showRecent(current)
                guard let chat = self.chat, chat.threadTools === owner,
                      owner.revealEditor(editor, from: chat) else {
                    self.reportFailure(RPCError(String(localized: "This thread is no longer available.")))
                    return
                }
            }
            if let transition = alert?.transitionCoordinator,
               transition.animate(alongsideTransition: nil, completion: { _ in resume() }) { return }
            DispatchQueue.main.async(execute: resume)
        })
        reader.present(alert, animated: true)
        return true
    }

    private func presentPalette(from source: ChatController?, restoring: (query: String, error: Error)? = nil) {
        guard presentedViewController == nil else { return }
        let palette = CommandPalette(active: self, machines: sessions?.machines ?? [self], chat: source) { [weak self] row, query in
            guard let self else { return }
            let id = row.hostID
            guard id == environment.id || sessions?.machine(id) != nil else {
                presentPalette(from: chat, restoring: (query, WorkspaceError.missingMachine))
                return
            }
            let open: (WorkspaceController) -> Void = { machine in
                // A lookup can outlive the machine switch. Only restore search
                // if the reader is still on the machine that handled the tap.
                let retry: (Error) -> Void = { [weak machine] error in
                    guard !Task.isCancelled, let machine, machine.viewIfLoaded?.window != nil else { return }
                    machine.presentPalette(from: machine.chat, restoring: (query, error))
                }
                switch row.target {
                case .action(let action):
                    machine.run(action, from: source) { retry(WorkspaceReadError.missingItem) }
                case .project(let id):
                    guard let project = machine.draftProject(id) else { retry(WorkspaceReadError.missingItem); return }
                    machine.startFreshDraft(project)
                case .draft(let id): machine.openDraft(id, onFailure: retry)
                case .thread(let id): machine.openThread(ThreadDestination(id: id), fromList: true, onFailure: retry)
                case .message(let thread, let query):
                    machine.openThread(ThreadDestination(id: thread.id, search: (query, thread.searchMessageID)),
                                       fromList: true, onFailure: retry)
                case .machine: break
                }
            }
            if case .machine = row.target { sessions?.select(id, combined: false) { $0.show(.primary) } }
            else if id == environment.id { open(self) }
            else { sessions?.select(id, then: open) }
        }
        if let restoring { palette.restore(restoring.query, error: restoring.error) }
        self.palette = palette
        let nav = UINavigationController(rootViewController: palette)
        nav.modalPresentationStyle = .formSheet
        nav.preferredContentSize = CGSize(width: 640, height: 600)
        placeSheet(nav, leading: source == nil || hasInspector)
        present(nav, animated: true)
    }

    func runTool(_ action: WorkspaceAction, from source: ChatController) {
        guard source === chat, availableActions(for: source).contains(action) else { return }
        switch action {
        case .files: source.files()
        case .changes: source.changes()
        case .terminal: source.terminal()
        case .output:
            guard let reader = source.threadTools?.output else { return }
            showTool(.output, from: source) { reader }
        case .browser: source.browser()
        case .devices:
            guard let id = source.threadID else { return }
            showTool(.devices, from: source) {
                let viewer = DevicePreviewViewController(rpc: rpc, environment: environment, threadID: id)
                viewer.onEmpty = { [weak self, weak viewer, weak tools = source.threadTools] in
                    if let source = tools?.activeSource, viewer?.viewIfLoaded?.window != nil { self?.closeTool(from: source) }
                }
                return viewer
            }
        default: break
        }
    }

    func run(_ action: WorkspaceAction) {
        run(action, from: chat)
    }

    private func run(_ action: WorkspaceAction, from chat: ChatController?, unavailable: () -> Void = {}) {
        guard chat == nil || chat === self.chat,
              availableActions(for: chat).contains(action) else { unavailable(); return }
        switch action {
        case .newThread:
            if inbox == nil, let chat, let project = draftProject(chat.project.id) { startFreshDraft(project) }
            else { composeFromList() }
        case .newProject: newProject()
        case .search:
            showThreadList()
            if let inbox { inbox.focusSearch() } else { sidebar.focusSearch() }
        case .find, .messages:
            guard let chat else { return }
            if !chat.isChatVisible { revealConversation() }
            if action == .find { chat.timeline.findInThread() }
            else { chat.timeline.showMessageIndex() }
        case .files, .changes, .terminal, .browser, .devices, .output:
            if let chat { runTool(action, from: chat) }
        case .agents:
            if let chat, !chat.isChatVisible { revealConversation() }
            chat?.agents.present()
        case .threadSettings:
            guard let chat, let thread = chat.thread else { unavailable(); return }
            let settings = ThreadSettingsViewController(rpc: rpc, environment: environment, thread: thread,
                                                        catalog: catalogReady ? catalog : nil)
            chat.settings = settings
            chat.presentWorkspaceSheet(settings)
        case .copyLink: copyLink(chat)
        case .moveWorkspace:
            guard let chat, let thread = chat.thread, chat.isChatVisible else { unavailable(); return }
            chooseThreadProject(thread, from: chat) { [weak chat] in chat?.thread }
        case .pulls, .issues:
            if let chat { showReview(project: chat.project, issues: action == .issues) }
            else { chooseReviewProject(issues: action == .issues) }
        case .triage: startTriage()
        case .workflows: showInspector(workflows())
        case .schedules: showInspector(schedules())
        case .usage: showUsage()
        case .openLink: enterLink()
        case .sharedItems: showSharedItems()
        case .settings: onSettings?()
        case .sidebar:
            if !isCollapsed, displayMode != .secondaryOnly { hide(.primary) }
            else { showThreadList() }
        case .machines: sessions?.showAll()
        case .nextMachine:
            guard let machines = sessions?.machines, machines.count > 1, let index = machines.firstIndex(of: self) else {
                onSettings?()
                return
            }
            onSwitch?(machines[(index + 1) % machines.count].environment, nil)
        }
    }

    private func enterLink() {
        let form = PaneTextForm(String(localized: "Open T3 Code link"), placeholder: String(localized: "Thread or prompt link"),
                                action: String(localized: "Open")) { [weak self] text in
            do {
                guard let url = URL(string: text), let link = try ConversationLink(url) else { throw ConversationLink.Problem.malformed }
                self?.follow(.link(link))
            } catch { self?.reportFailure(error) }
        }
        form.field.keyboardType = .URL
        presentWorkspaceSheet(form)
    }

    func workflows(across machines: [WorkspaceController]? = nil) -> WorkflowsViewController {
        let list = WorkflowsViewController(machines: machines ?? [self])
        list.onOpenThread = { [weak self, weak list] host, id in
            self?.leaveTool(list?.navigationController) { self?.openThread(id, environmentID: host, linked: true) }
        }
        return list
    }

    func schedules() -> ScheduledTasksViewController {
        let list = ScheduledTasksViewController(rpc: rpc, environment: environment, projects: projects,
                                                catalog: catalog, workspace: data, copies: webhookCopies)
        list.onOpenThread = { [weak self, weak list] thread in self?.leaveTool(list?.navigationController) { self?.open(thread) } }
        return list
    }

    // The same page can be in the inspector or under Settings.
    func leaveTool(_ navigation: UINavigationController?, completion: @escaping () -> Void) {
        if let source = (navigation as? ThreadTools)?.source { closeTool(from: source, completion: completion) }
        else if let presentedViewController { presentedViewController.dismiss(animated: true, completion: completion) }
        else { closeInspector(completion: completion) }
    }

    func chooseReviewProject(issues: Bool) {
        let active = projects.filter { $0.raw["archivedAt"] == .null }
        if active.count == 1 { showReview(project: active[0], issues: issues); return }
        let picker = SidebarProjects(projects: active, mode: .review, selectedID: nil)
        picker.onPick = { [weak self] project in
            if let project { self?.showReview(project: project, issues: issues) }
        }
        presentWorkspaceSheet(picker)
    }

    func cancelOpening() {
        opening?.cancel()
        opening = nil
        pendingThread = nil
        pendingCompose = false
    }

    func openThread(_ id: String, environmentID: String? = nil, alternate: String? = nil, text: String? = nil, linked: Bool = false) {
        openThread(ThreadDestination(id: id, alternate: alternate, text: text, linked: linked), environmentID: environmentID)
    }

    func openThread(_ destination: ThreadDestination, environmentID: String? = nil, fromList: Bool = false,
                    onFailure: ((Error) -> Void)? = nil) {
        cancelOpening()
        skipRestoration()
        let fail = onFailure ?? { [weak self] error in self?.reportFailure(error) }
        if let environmentID, environmentID != environment.id {
            opening = Task { [weak self] in
                do {
                    let saved = try await EnvironmentAuth.shared.saved()
                    try Task.checkCancellation()
                    guard let next = saved.first(where: { $0.id == environmentID }) else { throw WorkspaceError.missingMachine }
                    self?.onSwitch?(next, .thread(destination))
                } catch { fail(error) }
            }
            return
        }
        guard environment.permissions.contains("orchestration:read") else {
            fail(RPCError(String(localized: "No permission to read threads")))
            return
        }
        let id = destination.id
        let shell = fromList ? sidebar.displayedShell : snapshot
        let unavailable = RPCError(String(localized: "This thread is no longer available."))
        let local = shell.threads.first(where: { $0.id == id }) ??
            destination.alternate.flatMap { other in shell.threads.first { $0.id == other } }
        if destination.fromWidget {
            guard shellReady, catalogReady else {
                pendingThread = destination
                return
            }
            guard let local, local.archivedAt == nil, let tags = catalog?.hiddenThreadTags else {
                fail(unavailable)
                return
            }
            let visibility = SidebarTags(environmentID: environment.id, hidden: tags)
            guard !visibility.hiddenIDs(in: shell.threads, isCached: false).contains(id) else {
                fail(unavailable)
                return
            }
        } else if fromList {
            guard receivedShell, !shell.isCached || local != nil else {
                fail(unavailable)
                return
            }
        } else if !receivedShell || (shell.isCached && !sidebar.canOpenCachedThread(local?.id ?? id, in: shell)) {
            pendingThread = destination
            return
        }
        if let local {
            finishOpening(local, destination: destination, fromList: fromList, fail: fail)
            return
        }
        opening = Task { [weak self, data] in
            do {
                let target = try await data.lookupThread(id)
                guard let self, !Task.isCancelled else { return }
                opening = nil
                let current = fromList ? sidebar.displayedShell : snapshot
                let latest = current.threads.first { $0.id == target.id }
                guard !fromList || !current.isCached || latest != nil else { throw unavailable }
                finishOpening(latest ?? target, destination: destination, fromList: fromList, fail: fail)
            } catch {
                guard !Task.isCancelled else { return }
                self?.opening = nil
                fail(error)
            }
        }
    }

    private func finishOpening(_ target: ThreadSummary, destination: ThreadDestination, fromList: Bool,
                               fail: (Error) -> Void) {
        if fromList {
            let shell = sidebar.displayedShell
            guard !shell.isCached || sidebar.canOpenCachedThread(target.id, in: shell),
                  !sidebar.visibleThreads([target]).isEmpty else {
                fail(RPCError(String(localized: "This thread is no longer available.")))
                return
            }
        }
        guard project(target.projectId) != nil else { fail(WorkspaceError.unavailable); return }
        guard let opened = open(target, linked: destination.linked) else { return }
        // Switching machines can land on a chat that was already selected there.
        sessions?.recordSelection(in: self)
        if !fromList, !destination.linked, let recentChatID { threadList.revealSelection(recentChatID) }
        if let text = destination.text { prefill(text, in: opened) }
        if let search = destination.search { opened.find(search.query, messageID: search.messageID) }
        if let message = destination.citationMessageID { opened.showCitationMessage(message) }
    }

    func follow(_ route: WorkspaceRoute) {
        switch route {
        case .compose:
            cancelOpening()
            skipRestoration()
            if inbox != nil { sessions?.compose() }
            else if !sidebar.canDraft { reportFailure(WorkspaceError.readOnly) }
            else if !receivedShell && sidebar.drafts.isEmpty { pendingCompose = true }
            else { run(.newThread) }
        case .sharedItem(let id): showSharedItems(start: id)
        case .recent(let host, let id): openThread(id, environmentID: host)
        case .thread(let id): openThread(id)
        case .link(let link):
            if link.text == nil, let id = link.threadID, link.environmentID == nil || link.environmentID == environment.id {
                openThread(id, alternate: link.alternateThreadID, linked: true)
                return
            }
            let review = LinkReviewViewController(link: link, environment: environment, projects: projects,
                threads: snapshot.threads, catalog: catalog, onThread: { [weak self] id, text in
                    self?.openThread(id, text: text, linked: true)
                }, onNew: { [weak self] project, text, selection in
                    guard let self, canWrite else { return }
                    if chat?.project.id != project.id || chat?.threadID != nil || chat?.newDraftKey != nil { newThread(project, linked: true) }
                    prefill(text, selection: selection)
                }, onSwitch: { [weak self] machine in self?.onSwitch?(machine, .link(link)) })
            linkReview = review
            frontController.presentWorkspaceSheet(review)
        }
    }

    private func prefill(_ text: String, in target: ChatController? = nil, selection: ChatSelection? = nil) {
        guard let chat = target ?? chat, chat.canCompose else { reportFailure(WorkspaceError.readOnly); return }
        if !chat.isChatVisible { revealConversation() }
        chat.loadViewIfNeeded()
        do {
            try chat.composer.prefill(text, selection: selection)
            chat.composer.focus()
        } catch {
            let alert = chat.paneConfirmation(title: String(localized: "Keep the current draft?"),
                                          message: error.localizedDescription)
            alert.addAction(UIAlertAction(title: String(localized: "Append to draft"), style: .default) { [weak chat] _ in
                do { try chat?.composer.appendContext(text); chat?.composer.focus() }
                catch { chat?.reportFailure(error) }
            })
            chat.present(alert, animated: true)
        }
    }
}
