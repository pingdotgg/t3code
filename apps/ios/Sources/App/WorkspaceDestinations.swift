import UIKit

struct ThreadDestination {
    let id: String
    var alternate: String?
    var text: String?
    var search: (query: String, messageID: String?)?
    var linked = false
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
    var availableActions: [WorkspaceAction] { availableActions(for: commandChat) }

    func availableActions(for chat: ChatController?) -> [WorkspaceAction] {
        let scopes = environment.permissions
        let live = connected && !showingCache
        let liveChat = live && chat != nil && chat?.showingCache != true
        let hasThread = chat?.threadID != nil
        return WorkspaceAction.allCases.filter { action in
            switch action {
            case .newThread: return inbox != nil || (live && canWrite)
            case .newProject: return live && canWrite
            case .triage: return live && canWrite && catalog?.supportsTriage == true
            case .find, .messages, .copyLink: return hasThread
            case .files: return liveChat && scopes.contains("filesystem:read")
            case .changes: return liveChat && scopes.contains("orchestration:read")
            case .terminal: return liveChat && hasThread && !scopes.isDisjoint(with: ["terminal:read", "terminal:operate"])
            case .browser, .devices: return liveChat && hasThread && scopes.contains("orchestration:read")
            case .agents: return liveChat && hasThread && scopes.contains("orchestration:read")
            case .pulls, .issues, .workflows, .schedules: return live && scopes.contains("orchestration:read")
            case .usage: return live && scopes.contains("diagnostics:read")
            case .sharedItems: return SharedItemsController.available
            case .sidebar: return !isCollapsed || chat != nil
            case .beside: return canShowBesideChat && chat != nil && chat === self.chat
            case .settings, .machines, .nextMachine, .search, .openLink: return true
            }
        }
    }

    func menuActions(_ options: [WorkspaceAction], from source: ChatController? = nil) -> [UIAction] {
        let fromChat = source != nil
        let available = availableActions(for: source ?? commandChat)
        return options.filter { available.contains($0) }.map { action in
            let label = action.label
            return UIAction(title: label.title, image: UIImage(systemName: label.symbol)) { [weak self, weak source] _ in
                guard let self, !fromChat || source != nil else { return }
                run(action, from: source ?? commandChat)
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
            presentPalette(beside: false, from: source ?? commandChat)
        }
    }

    func updateWorkspaceButtons() {
        inbox?.updateButtons()
        sidebar.workspaceButtons = SidebarToolbar.items(leading: menuActions(WorkspaceToolbar().visible),
                                                       trailing: [paletteAction()])
    }

    func destinations() -> UIMenu {
        let customize = UIAction(title: String(localized: "Customize toolbar"), image: UIImage(systemName: "slider.horizontal.3")) { [weak self] _ in
            let editor = WorkspaceToolbarController(style: .insetGrouped)
            editor.onChange = { [weak self] in self?.updateWorkspaceButtons() }
            self?.present(UINavigationController(rootViewController: editor), animated: true)
        }
        return UIMenu(children: [paletteAction()] + menuActions((inbox == nil ? [.machines] : []) + [.openLink, .sharedItems, .pulls, .issues, .triage, .workflows, .schedules, .usage]) +
            [UIMenu(options: .displayInline, children: [customize])])
    }

    func showPalette() {
        presentPalette(beside: false, from: commandChat)
    }

    private func presentPalette(beside: Bool, from source: ChatController?) {
        guard pairedRoot.presentedViewController == nil else { return }
        let palette = CommandPalette(active: self, machines: sessions?.machines ?? [self], chat: source, beside: beside) { [weak self] id, target in
            guard let self else { return }
            if beside {
                guard let machine = id == environment.id ? self : sessions?.machine(id) else {
                    reportFailure(WorkspaceError.missingMachine)
                    return
                }
                switch target {
                case .thread(let id): openBeside(.init(id: id), on: machine)
                case .message(let thread, let query):
                    openBeside(.init(id: thread.id, search: (query, thread.searchMessageID)), on: machine)
                default: break
                }
                return
            }
            if case .action(let action) = target { run(action, from: source); return }
            if case .machine(let id) = target {
                sessions?.select(id, combined: false) { $0.show(.primary) }
                return
            }
            let open: (WorkspaceController) -> Void = { machine in
                switch target {
                case .project(let id):
                    guard machine.connected, machine.canWrite, !machine.showingCache,
                          let project = machine.project(id), project.raw["archivedAt"] == .null else { machine.reportFailure(WorkspaceError.unavailable); return }
                    machine.startFreshDraft(project)
                case .thread(let id): machine.openThread(id)
                case .message(let thread, let query):
                    machine.openThread(ThreadDestination(id: thread.id, search: (query, thread.searchMessageID)))
                case .machine, .action: break
                }
            }
            if id == environment.id { open(self) }
            else { sessions?.select(id, then: open) }
        }
        self.palette = palette
        let nav = UINavigationController(rootViewController: palette)
        nav.modalPresentationStyle = .formSheet
        nav.preferredContentSize = CGSize(width: 640, height: 600)
        placeSheet(nav, leading: source == nil || source === pairedRoot.chat)
        pairedRoot.present(nav, animated: true)
    }

    func runTool(_ action: WorkspaceAction, from source: ChatController) {
        guard source === chat || source === sideChat, availableActions(for: source).contains(action) else { return }
        switch action {
        case .files: source.files()
        case .changes: source.changes()
        case .terminal: source.terminal()
        case .browser: source.browser()
        case .devices:
            guard let id = source.threadID else { return }
            showTool(.devices, from: source) {
                let viewer = DevicePreviewViewController(rpc: rpc, environment: environment, threadID: id)
                viewer.onEmpty = { [weak self, weak viewer, weak source] in
                    if let source, viewer?.viewIfLoaded?.window != nil { self?.closeTool(from: source) }
                }
                return viewer
            }
        default: break
        }
    }

    func run(_ action: WorkspaceAction) {
        run(action, from: commandChat)
    }

    private func run(_ action: WorkspaceAction, from chat: ChatController?) {
        guard chat == nil || chat === self.chat || chat === sideChat,
              availableActions(for: chat).contains(action) else { return }
        switch action {
        case .newThread:
            if inbox != nil { sessions?.compose() }
            else if let project = chat?.project { startFreshDraft(project) } else { sidebar.newThread() }
        case .newProject: newProject()
        case .search:
            pairedRoot.showPairList()
            if let inbox = pairedRoot.inbox { inbox.focusSearch() } else { pairedRoot.sidebar.focusSearch() }
        case .find, .messages:
            guard let chat else { return }
            if chat.viewIfLoaded?.window == nil { revealConversation(chat) }
            if action == .find { chat.timeline.findInThread() }
            else { chat.timeline.showMessageIndex() }
        case .beside: presentPalette(beside: true, from: chat)
        case .files, .changes, .terminal, .browser, .devices:
            if let chat { runTool(action, from: chat) }
        case .agents:
            if let chat, chat.viewIfLoaded?.window == nil { revealConversation(chat) }
            chat?.agents.present()
        case .copyLink: copyLink(chat)
        case .pulls, .issues:
            if let chat { showReview(project: chat.project, issues: action == .issues, from: chat) }
            else { chooseReviewProject(issues: action == .issues) }
        case .triage: startTriage()
        case .workflows: showInspector(workflows(), from: chat)
        case .schedules: showInspector(schedules(), from: chat)
        case .usage:
            let usage = TokenUsageViewController(rpc: rpc)
            if environment.permissions.contains("orchestration:read") {
                usage.providerLabel = { [weak self] id in self?.catalog?.providers.first { $0.id == id }?.name ?? id }
                usage.onProvider = { [weak self, weak usage] id in
                    guard let self else { return }
                    let provider = ServerSettingsViewController(rpc: rpc, environment: environment, providerID: id)
                    usage?.navigationController?.pushViewController(provider, animated: true)
                }
            }
            showInspector(usage, from: chat)
        case .openLink: enterLink()
        case .sharedItems: showSharedItems()
        case .settings: onSettings?()
        case .sidebar:
            let root = pairedRoot
            if !root.isCollapsed, root.displayMode != .secondaryOnly { root.hide(.primary) }
            else { root.showPairList() }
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
        let alert = UIAlertController(title: String(localized: "Open T3 Code link"), message: nil, preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = String(localized: "Thread or prompt link")
            field.keyboardType = .URL
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Open"), style: .default) { [weak self, weak alert] _ in
            let text = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let open = {
                do {
                    guard let url = URL(string: text), let link = try ConversationLink(url) else { throw ConversationLink.Problem.malformed }
                    self?.follow(.link(link))
                } catch { self?.reportFailure(error) }
            }
            if let coordinator = alert?.transitionCoordinator, coordinator.animate(alongsideTransition: nil, completion: { _ in open() }) { return }
            DispatchQueue.main.async(execute: open)
        })
        pairedRoot.present(alert, animated: true)
    }

    func workflows() -> WorkflowsViewController {
        let list = WorkflowsViewController(rpc: rpc, environment: environment)
        list.onOpenThread = { [weak self, weak list] thread in self?.leaveTool(list?.navigationController) { self?.open(thread, linked: true) } }
        list.onOpenRemoteThread = { [weak self, weak list] host, id in
            self?.leaveTool(list?.navigationController) { self?.openThread(id, environmentID: host, linked: true) }
        }
        return list
    }

    func schedules() -> ScheduledTasksViewController {
        let list = ScheduledTasksViewController(rpc: rpc, environment: environment, projects: projects, catalog: catalog, workspace: data)
        list.onOpenThread = { [weak self, weak list] thread in self?.leaveTool(list?.navigationController) { self?.open(thread) } }
        return list
    }

    // The same page can be beside a chat, in the inspector or under Settings.
    func leaveTool(_ navigation: UINavigationController?, completion: @escaping () -> Void) {
        if let source = (navigation as? ThreadTools)?.source { closeTool(from: source, completion: completion) }
        else if let presentedViewController { presentedViewController.dismiss(animated: true, completion: completion) }
        else { closeInspector(completion: completion) }
    }

    private func chooseReviewProject(issues: Bool) {
        let active = projects.filter { $0.raw["archivedAt"] == .null }
        if active.count == 1 { showReview(project: active[0], issues: issues); return }
        let picker = SidebarProjects(projects: active, mode: .review, selectedID: nil)
        picker.onPick = { [weak self] project in
            if let project { self?.showReview(project: project, issues: issues) }
        }
        present(UINavigationController(rootViewController: picker), animated: true)
    }

    func showReview(project: Project, issues: Bool = false, from source: ChatController? = nil) {
        let review = ReviewViewController(rpc: rpc, environment: environment, projectID: project.id, showIssues: issues)
        showInspector(review, from: source)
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

    func openThread(_ destination: ThreadDestination, environmentID: String? = nil) {
        cancelOpening()
        skipRestoration()
        if let environmentID, environmentID != environment.id {
            opening = Task { [weak self] in
                do {
                    let saved = try await EnvironmentAuth.shared.saved()
                    try Task.checkCancellation()
                    guard let next = saved.first(where: { $0.id == environmentID }) else { throw WorkspaceError.missingMachine }
                    self?.onSwitch?(next, .thread(destination))
                } catch { self?.reportFailure(error) }
            }
            return
        }
        guard environment.permissions.contains("orchestration:read") else {
            reportFailure(RPCError(String(localized: "No permission to read threads")))
            return
        }
        let id = destination.id
        let local = snapshot.threads.first(where: { $0.id == id }) ??
            destination.alternate.flatMap { other in snapshot.threads.first { $0.id == other } }
        if !receivedShell || (snapshot.isCached && !snapshot.cachedThreadIDs.contains(local?.id ?? id)) {
            pendingThread = destination
            return
        }
        opening = Task { [weak self, data] in
            do {
                let target: ThreadSummary
                if let local { target = local }
                else { target = try await data.lookupThread(id) }
                guard let self, !Task.isCancelled else { return }
                opening = nil
                guard project(target.projectId) != nil else { throw WorkspaceError.unavailable }
                guard let opened = open(target, linked: destination.linked) else { return }
                if let text = destination.text { prefill(text, in: opened) }
                if let search = destination.search { opened.find(search.query, messageID: search.messageID) }
            } catch { self?.reportFailure(error) }
        }
    }

    func follow(_ route: WorkspaceRoute) {
        switch route {
        case .compose:
            if inbox != nil { sessions?.compose(); return }
            cancelOpening()
            skipRestoration()
            if !receivedShell || snapshot.isCached || (catalog == nil && !sidebar.tagSettingsUnavailable) { pendingCompose = true }
            else if canWrite {
                if let project = commandChat?.project { startFreshDraft(project) }
                else { sidebar.newThread() }
            }
            else { reportFailure(WorkspaceError.readOnly) }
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
            pairedRoot.frontController.present(UINavigationController(rootViewController: review), animated: true)
        }
    }

    private func prefill(_ text: String, in target: ChatController? = nil, selection: ChatSelection? = nil) {
        guard let chat = target ?? chat, chat.canCompose else { reportFailure(WorkspaceError.readOnly); return }
        if chat.viewIfLoaded?.window == nil { revealConversation(chat) }
        chat.loadViewIfNeeded()
        do {
            try chat.composer.prefill(text, selection: selection)
            chat.composer.focus()
        } catch {
            let alert = UIAlertController(title: String(localized: "Keep the current draft?"),
                                          message: error.localizedDescription, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: String(localized: "Append to draft"), style: .default) { [weak chat] _ in
                do { try chat?.composer.appendContext(text); chat?.composer.focus() }
                catch { chat?.reportFailure(error) }
            })
            chat.present(alert, animated: true)
        }
    }
}
