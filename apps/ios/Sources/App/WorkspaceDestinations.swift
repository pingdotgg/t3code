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
    var availableActions: [WorkspaceAction] { availableActions(for: chat) }

    private func availableActions(for chat: ChatController?) -> [WorkspaceAction] {
        let scopes = environment.permissions
        let live = connected && !showingCache
        let liveChat = live && chat != nil && chat?.showingCache != true
        let hasThread = chat?.threadID != nil
        return WorkspaceAction.allCases.filter { action in
            switch action {
            case .newThread, .newProject: return live && canWrite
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
            case .settings, .machines, .nextMachine, .search, .openLink: return true
            }
        }
    }

    func menuActions(_ options: [WorkspaceAction], from source: ChatController? = nil) -> [UIAction] {
        let fromChat = source != nil
        let available = availableActions(for: source ?? chat)
        return options.filter { available.contains($0) }.map { action in
            let label = action.label
            return UIAction(title: label.title, image: UIImage(systemName: label.symbol)) { [weak self, weak source] _ in
                guard let self else { return }
                guard fromChat else { run(action); return }
                guard let source, source === chat || source === sideChat else { return }
                switch action {
                case .copyLink: copyLink(source)
                case .agents: source.agents.present()
                default: moveToMain(source) { self.run(action) }
                }
            }
        }
    }

    private func copyLink(_ source: ChatController?) {
        guard let id = source?.threadID, let url = ThreadLinks.hosted(environmentID: environment.id, threadID: id) else { return }
        UIPasteboard.general.string = url.absoluteString
        UIImpactFeedbackGenerator(style: .light, view: view).impactOccurred()
    }

    func paletteAction() -> UIAction {
        UIAction(title: String(localized: "Command palette"), image: UIImage(systemName: "command")) { [weak self] _ in
            self?.showPalette()
        }
    }

    func updateWorkspaceButtons() {
        func button(_ action: UIAction) -> UIButton {
            let button = UIButton(type: .system)
            button.setImage(action.image, for: .normal)
            button.setPreferredSymbolConfiguration(.init(pointSize: 20), forImageIn: .normal)
            button.tintColor = .label
            button.accessibilityLabel = action.title
            button.largeContentTitle = action.title
            button.showsLargeContentViewer = true
            button.addAction(action, for: .touchUpInside)
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            return button
        }
        // Separate bar items add system spacing that crowds the narrow split column.
        let shortcuts = menuActions(WorkspaceToolbar().visible).map(button)
        var items: [UIBarButtonItem] = []
        if !shortcuts.isEmpty {
            items.append(UIBarButtonItem(customView: UIStackView(arrangedSubviews: shortcuts)))
        }
        sidebar.workspaceButtons = items + [.flexibleSpace(), UIBarButtonItem(customView: button(paletteAction()))]
    }

    func destinations() -> UIMenu {
        let customize = UIAction(title: String(localized: "Customize toolbar"), image: UIImage(systemName: "slider.horizontal.3")) { [weak self] _ in
            let editor = WorkspaceToolbarController(style: .insetGrouped)
            editor.onChange = { [weak self] in self?.updateWorkspaceButtons() }
            self?.present(UINavigationController(rootViewController: editor), animated: true)
        }
        return UIMenu(children: [paletteAction()] + menuActions([.machines, .openLink, .sharedItems, .pulls, .issues, .triage, .workflows, .schedules, .usage]) +
            [UIMenu(options: .displayInline, children: [customize])])
    }

    @objc func showPalette() {
        guard presentedViewController == nil else { return }
        performAction { [weak self] in
            let saved = try await EnvironmentAuth.shared.saved()
            guard let self, view.window != nil, presentedViewController == nil else { return }
            let machines = saved.filter { $0.id != self.environment.id }
            let actions = availableActions.filter { $0 != .nextMachine }
            let ready = sidebar.hasTagSettings || sidebar.tagSettingsUnavailable
            let palette = CommandPalette(data: ready && connected ? data : nil, shell: ready ? snapshot : ShellSnapshot(), current: chat?.threadID,
                                         actions: actions, machines: machines, tags: sidebar.tagVisibility) { [weak self] target in
                guard let self else { return }
                switch target {
                case .action(let action): run(action)
                case .project(let id):
                    if canWrite, let project = project(id) { startFreshDraft(project) }
                case .thread(let id): openThread(id)
                case .message(let thread, let query):
                    open(thread)
                    chat?.find(query, messageID: thread.searchMessageID)
                case .machine(let id):
                    if let next = machines.first(where: { $0.id == id }) { onSwitch?(next, nil) }
                }
            }
            self.palette = palette
            let nav = UINavigationController(rootViewController: palette)
            nav.modalPresentationStyle = .formSheet
            nav.preferredContentSize = CGSize(width: 640, height: 600)
            present(nav, animated: true)
        }
    }

    func run(_ action: WorkspaceAction) {
        guard availableActions.contains(action) else { return }
        switch action {
        case .newThread:
            if let project = chat?.project { startFreshDraft(project) } else { sidebar.newThread() }
        case .newProject: newProject()
        case .search:
            show(.primary)
            sidebar.focusSearch()
        case .find: chat?.timeline.findInThread()
        case .messages: chat?.timeline.showMessageIndex()
        case .files: chat?.files()
        case .changes: chat?.changes()
        case .terminal: chat?.terminal()
        case .browser: chat?.browser()
        case .devices:
            guard let id = chat?.threadID else { return }
            showTool(.devices) {
                let viewer = DevicePreviewViewController(rpc: rpc, environment: environment, threadID: id)
                viewer.onEmpty = { [weak self, weak viewer] in
                    if viewer?.viewIfLoaded?.window != nil { self?.closeInspector() }
                }
                return viewer
            }
        case .agents: chat?.agents.present()
        case .copyLink: copyLink(chat)
        case .pulls, .issues:
            if let project = chat?.project { showReview(project: project, issues: action == .issues) }
            else { chooseReviewProject(issues: action == .issues) }
        case .triage: startTriage()
        case .workflows: showInspector(workflows())
        case .schedules: showInspector(schedules())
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
            showInspector(usage)
        case .openLink: enterLink()
        case .sharedItems: showSharedItems()
        case .settings: onSettings?()
        case .sidebar:
            if !isCollapsed, displayMode != .secondaryOnly { hide(.primary) }
            else { show(.primary) }
        case .machines:
            let inbox = MachinesViewController(active: environment, data: data, rpc: rpc) { [weak self] host, id, query, messageID in
                let target = ThreadDestination(id: id, search: query.map { ($0, messageID) })
                self?.openThread(target, environmentID: host)
            }
            present(UINavigationController(rootViewController: inbox), animated: true)
        case .nextMachine:
            performAction { [weak self] in
                let saved = try await EnvironmentAuth.shared.saved()
                guard let self else { return }
                guard saved.count > 1, let index = saved.firstIndex(where: { $0.id == self.environment.id }) else {
                    onSettings?()
                    return
                }
                onSwitch?(saved[(index + 1) % saved.count], nil)
            }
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
        present(alert, animated: true)
    }

    func workflows() -> WorkflowsViewController {
        let list = WorkflowsViewController(rpc: rpc, environment: environment)
        list.onOpenThread = { [weak self] thread in self?.leaveTool { self?.open(thread, linked: true) } }
        list.onOpenRemoteThread = { [weak self] host, id in self?.leaveTool { self?.openThread(id, environmentID: host, linked: true) } }
        return list
    }

    func schedules() -> ScheduledTasksViewController {
        let list = ScheduledTasksViewController(rpc: rpc, environment: environment, projects: projects, catalog: catalog, workspace: data)
        list.onOpenThread = { [weak self] thread in self?.leaveTool { self?.open(thread) } }
        return list
    }

    // Workflows and schedules are available both in the inspector and in Settings.
    private func leaveTool(_ completion: @escaping () -> Void) {
        if let presentedViewController { presentedViewController.dismiss(animated: true, completion: completion) }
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

    func showReview(project: Project, issues: Bool = false) {
        let review = ReviewViewController(rpc: rpc, environment: environment, projectID: project.id, showIssues: issues)
        showInspector(review)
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
            cancelOpening()
            skipRestoration()
            if !receivedShell || snapshot.isCached || (catalog == nil && !sidebar.tagSettingsUnavailable) { pendingCompose = true }
            else if canWrite {
                if let project = chat?.project { startFreshDraft(project) }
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
            frontController.present(UINavigationController(rootViewController: review), animated: true)
        }
    }

    private func prefill(_ text: String, in target: ChatController? = nil, selection: ChatSelection? = nil) {
        guard let chat = target ?? chat, chat.canCompose else { reportFailure(WorkspaceError.readOnly); return }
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
