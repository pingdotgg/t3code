import UIKit

final class WorkspaceController: UISplitViewController, UISplitViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    let environment: SavedEnvironment
    let rpc: RPCClient
    let data: WorkspaceData
    let commands: ChatCommands
    var canWrite: Bool { environment.permissions.contains("orchestration:operate") }
    var onSettings: (() -> Void)?
    var onReconnect: (() -> Void)?
    var onSwitch: ((SavedEnvironment, WorkspaceRoute?) -> Void)?
    weak var sessions: WorkspaceSessions?
    private(set) var detailReturnButton: UIBarButtonItem?
    weak var parentMachine: WorkspaceController? {
        didSet {
            sidebar.returnButton = visitCloseButton()
            detailReturnButton = visitCloseButton()
            if chat == nil { detailNavigation.topViewController?.navigationItem.leftBarButtonItem = detailReturnButton }
            for page in openChats { page.viewIfLoaded?.setNeedsLayout() }
        }
    }
    private let primaryNavigation = WorkspaceColumn()
    var inbox: MachinesViewController? { primaryNavigation.viewControllers.first as? MachinesViewController }

    func setInbox(_ inbox: MachinesViewController?) {
        let root: UIViewController = inbox ?? sidebar
        guard primaryNavigation.viewControllers.first !== root else { return }
        primaryNavigation.setViewControllers([root] + primaryNavigation.viewControllers.dropFirst(), animated: false)
    }

    func composeFromList() {
        if inbox != nil { sessions?.compose() } else { sidebar.newThread() }
    }
    let sidebar = SidebarViewController()
    private let detailNavigation = WorkspaceColumn()
    var chat: ChatController? { detailNavigation.topViewController as? ChatController }
    private weak var selectedChat: ChatController?
    private var bookmarks: ReadingPositions
    private var geometry: WorkspaceGeometry?
    private(set) var hasHinge = false
    private var savedSidebarMode: DisplayMode?
    private var wideSidebarMode: DisplayMode = .oneBesideSecondary
    private weak var inspector: WorkspaceColumn? {
        willSet {
            if newValue !== inspector {
                (inspector?.viewControllers.first as? MachinePane)?.detach()
                foldedChat = nil
            }
        }
    }
    // When the main editor owns the keyboard, keep it on the outer display.
    // UIKit releases the other column until there is room for it again.
    private var foldedChat: WorkspaceColumn? {
        didSet { chat?.viewIfLoaded?.setNeedsLayout() }
    }
    private lazy var secondChatButton = UIBarButtonItem(primaryAction: UIAction(
        title: String(localized: "Show second chat"), image: UIImage(systemName: "rectangle.split.2x1")
    ) { [weak self] _ in self?.showFoldedChat() })
    var foldedChatButton: UIBarButtonItem? { foldedChat == nil ? nil : secondChatButton }

    func showFoldedChat() {
        guard let foldedChat, presentedViewController == nil else { return }
        chat?.viewIfLoaded?.endEditing(true)
        presentInspector(foldedChat, animated: UIView.areAnimationsEnabled)
    }
    var besideMachine: WorkspaceController? { (inspector?.viewControllers.first as? MachinePane)?.machine }
    private weak var pendingFold: SheetDismissal?
    var sideChat: ChatController? { inspector?.topViewController as? ChatController }
    func ownsInspector(_ navigation: UINavigationController) -> Bool { inspector === navigation }
    func isMainRoot(_ page: ChatController) -> Bool { detailNavigation.viewControllers.first === page }
    var canShowBesideChat: Bool {
        if #available(iOS 26, *) { return !(parent is MachinePane) && !isCollapsed && geometry?.supportsInspectorColumn == true }
        return false
    }
    private var threadTools: ThreadTools?
    private var tasks: [Task<Void, Never>] = []
    private var stopped = false
    private(set) var receivedShell = false
    private(set) var snapshot = ShellSnapshot()
    weak var palette: CommandPalette?
    weak var linkReview: LinkReviewViewController?
    weak var sharedItems: SharedItemsController?
    var seenShares = Set<UUID>()
    var opening: Task<Void, Never>?
    var pendingCompose = false
    var pendingThread: ThreadDestination?
    var projects: [Project] { snapshot.projects }
    private var needsAccount = false
    var requiresSignIn: Bool { needsAccount }
    private var pendingProject: String?
    private var pendingPin: (id: String, key: String)?
    private var restoredSelection = false
    private var selectionKey: String { "openThread/" + environment.id }
    private(set) var catalog: ProviderCatalog?
    private var transportError: String?
    private var shellError: String?
    private var catalogError: String?
    private(set) var connected = false

    init(environment: SavedEnvironment) {
        self.environment = environment
        bookmarks = ReadingPositions(environmentID: environment.id)
        let rpc = RPCClient(environmentID: environment.id)
        self.rpc = rpc
        data = WorkspaceData(rpc: rpc, environmentID: environment.id)
        commands = ChatCommands(rpc: rpc)
        super.init(style: .doubleColumn)
        delegate = self
        primaryBackgroundStyle = .sidebar
        preferredDisplayMode = .oneBesideSecondary
        minimumPrimaryColumnWidth = 280
        sidebar.environmentID = environment.id
        sidebar.workspace = data
        sidebar.environmentName = environment.name
        sidebar.canWrite = canWrite
        sidebar.navigationItem.backButtonDisplayMode = .minimal
        sidebar.navigationItem.titleMenuProvider = { [weak self] _ in self?.destinations() }
        wireSidebar()
        primaryNavigation.setViewControllers([sidebar], animated: false)
        setViewController(primaryNavigation, for: .primary)
        setViewController(detailNavigation, for: .secondary)
        showPlaceholder()
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        restoreIfNeeded()
        checkSharedItems()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            sidebar.registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { [weak self] (_: SidebarViewController, _) in
                self?.updateWorkspaceButtons()
            }
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (controller: WorkspaceController, _) in
                controller.view.setNeedsLayout()
                controller.chat?.viewIfLoaded?.setNeedsLayout()
                controller.sideChat?.viewIfLoaded?.setNeedsLayout()
            }
            view.addInteraction(UIHingeInteraction { [weak self] _, update in
                guard let self, !hasHinge, update.hinge != nil else { return }
                hasHinge = true
                view.setNeedsLayout()
                chat?.viewIfLoaded?.setNeedsLayout()
            })
        }
        #endif
        start()
    }

    func start() {
        if !stopped && tasks.isEmpty { subscribe() }
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        var division: CGRect?
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            // The inner display can lay out before the first hinge update.
            let folds = view.reservedRegions(kind: .division, options: .includeInactive)
            if !folds.isEmpty { hasHinge = true }
            division = folds.first(where: { $0.isActive })?.frame
        }
        #endif
        let next = WorkspaceGeometry(size: view.bounds.size, insets: view.safeAreaInsets,
                                     hinge: hasHinge, division: division,
                                     rightToLeft: view.effectiveUserInterfaceLayoutDirection == .rightToLeft)
        guard next != geometry, view.bounds.width > 0 else { return }
        let changedPlacement = next.supportsInspectorColumn != geometry?.supportsInspectorColumn
        geometry = next
        updateSidebar()
        let maximum = next.pinsSidebar ? next.sidebar : max(380, next.sidebar)
        if maximum > maximumPrimaryColumnWidth { maximumPrimaryColumnWidth = maximum }
        minimumPrimaryColumnWidth = next.pinsSidebar ? next.sidebar : 280
        maximumPrimaryColumnWidth = maximum
        preferredPrimaryColumnWidth = next.sidebar
        if #available(iOS 26, *) {
            minimumSecondaryColumnWidth = 320
            if next.inspector > maximumInspectorColumnWidth { maximumInspectorColumnWidth = next.inspector }
            minimumInspectorColumnWidth = next.inspector
            maximumInspectorColumnWidth = next.inspector
            preferredInspectorColumnWidth = next.inspector
        }
        if changedPlacement { adaptInspector() }
    }

    func splitViewController(_ svc: UISplitViewController, topColumnForCollapsingToProposedTopColumn proposed: Column) -> Column {
        chat == nil ? .primary : .secondary
    }

    func splitViewController(_ svc: UISplitViewController, displayModeForExpandingToProposedDisplayMode proposed: DisplayMode) -> DisplayMode {
        // The inspector will return from its sheet. Avoid revealing the sidebar
        // underneath it and immediately starting a second column transition.
        if inspector != nil && savedSidebarMode != nil { return .secondaryOnly }
        if geometry?.overlay == true { return chat == nil ? .oneOverSecondary : .secondaryOnly }
        return .oneBesideSecondary
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        // UIKit can hide the sidebar before the first narrow layout. Remember
        // the user's choice while the wide layout is still on screen.
        if !(parent is MachinePane), !isCollapsed, geometry?.overlay == false, savedSidebarMode == nil, transitionCoordinator == nil {
            wideSidebarMode = displayMode == .secondaryOnly ? .secondaryOnly : .oneBesideSecondary
        }
        // UIKit can hide the inspector without sending didHide for that column.
        if #available(iOS 26, *), canShowBesideChat, let inspector,
           viewController(for: .inspector) === inspector, !isShowing(.inspector) {
            finishHidingInspector()
        }
    }

    func splitViewControllerDidCollapse(_ svc: UISplitViewController) { adaptInspector() }
    func splitViewControllerDidExpand(_ svc: UISplitViewController) { adaptInspector() }

    // Rotation can cross the column threshold without changing the size class.
    // Move the same stack once UIKit has finished the transition.
    private func adaptInspector() {
        guard #available(iOS 26, *), let nav = inspector else { return }
        let adapt = { [weak self, weak nav] in
            guard let self, let nav, self.inspector === nav else { return }
            let sheet = self.presentedViewController
            if let cover = nav.presentedViewController ?? (sheet === nav ? nil : sheet) {
                guard self.pendingFold == nil else { return }
                let pending = SheetDismissal()
                pending.onDismiss = { [weak self] in
                    self?.pendingFold = nil
                    self?.adaptInspector()
                }
                self.pendingFold = pending
                cover.view.addSubview(pending)
                return
            }
            if !self.canShowBesideChat {
                guard self.viewController(for: .inspector) === nav else { return }
                // UIKit can already be presenting the inspector automatically
                // by the time it reports the collapse.
                if self.chat?.composer.hasFocus == true, self.sideChat != nil || self.besideMachine != nil {
                    self.foldedChat = nav
                    self.hide(.inspector)
                    self.setViewController(nil, for: .inspector)
                    return
                }
                guard self.presentedViewController == nil else { return }
                self.setViewController(nil, for: .inspector)
                self.chat?.viewIfLoaded?.endEditing(true)
                self.presentInspector(nav, animated: false)
            } else if self.foldedChat === nav {
                self.presentInspector(nav, animated: false)
            } else if self.viewController(for: .inspector) === nav, !self.isShowing(.inspector) {
                self.presentInspector(nav, animated: false)
            } else if self.presentedViewController === nav, !nav.isBeingPresented, !nav.isBeingDismissed {
                nav.dismiss(animated: false) { [weak self] in
                    guard let self, self.inspector === nav else { return }
                    self.presentInspector(nav, animated: false)
                }
            }
        }
        if let coordinator = transitionCoordinator, coordinator.animate(alongsideTransition: nil, completion: { _ in adapt() }) { return }
        DispatchQueue.main.async { adapt() }
    }

    // A sheet may have its own delegate and can also be dismissed in code.
    // Retry the fold when its view leaves the window in either case.
    private final class SheetDismissal: UIView {
        var onDismiss: (() -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window == nil, let onDismiss else { return }
            self.onDismiss = nil
            removeFromSuperview()
            DispatchQueue.main.async { onDismiss() }
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        if let child = presentationController.presentedViewController as? WorkspaceController {
            for visit in child.openWorkspaces.reversed() { visit.finishVisit() }
        }
        if foldedChat == nil, inspector === presentationController.presentedViewController {
            if let sideChat { saveReadingPosition(of: sideChat) }
            inspector = nil
            updateSidebar()
        }
    }

    @available(iOS 26, *)
    func splitViewController(_ svc: UISplitViewController, didHide column: Column) {
        if column == .inspector { finishHidingInspector() }
    }

    @available(iOS 26, *)
    private func finishHidingInspector() {
        // A fold moves this stack to a sheet. A tool switch can reopen it in the same turn.
        let restore = { [weak self, weak inspector] in
            guard let self, let inspector, self.canShowBesideChat, self.pendingFold == nil,
                  self.inspector === inspector, self.viewController(for: .inspector) === inspector,
                  !self.isShowing(.inspector) else { return }
            if let chat = self.sideChat { self.saveReadingPosition(of: chat) }
            self.inspector = nil
            self.setViewController(nil, for: .inspector)
            self.updateSidebar()
        }
        if transitionCoordinator?.animate(alongsideTransition: nil, completion: { _ in restore() }) != true {
            DispatchQueue.main.async { restore() }
        }
    }

    private func wireSidebar() {
        sidebar.besideAction = { [weak self] thread in
            guard let self else { return nil }
            return besideAction(for: self, thread: thread, search: sidebar.searchTarget(for: thread))
        }
        sidebar.onTagVisibilityChange = { [weak self] in
            self?.palette?.dismiss(animated: true)
            self?.restoreIfNeeded()
            if let self { sessions?.changed(self) }
        }
        sidebar.onSelectMessage = { [weak self] thread, query in
            self?.open(thread)
            self?.chat?.find(query, messageID: thread.searchMessageID)
        }
        sidebar.onPalette = { [weak self] in self?.showPalette() }
        sidebar.onSettings = { [weak self] in self?.onSettings?() }
        sidebar.onRetry = { [weak self] in self?.retry() }
        sidebar.onNewProject = { [weak self] in self?.newProject() }
        sidebar.onProjectSettings = { [weak self] project in
            guard let self else { return }
            let settings = ProjectSettingsViewController(rpc: rpc, project: project, catalog: catalog,
                                                         permissions: environment.permissions)
            present(UINavigationController(rootViewController: settings), animated: true)
        }
        sidebar.onSelectThread = { [weak self] thread in self?.open(thread) }
        sidebar.onNewScratch = { [weak self] in self?.newScratchThread() }
        sidebar.onSameCheckout = { [weak self] thread in self?.newThreadOnSameCheckout(as: thread) }
        sidebar.openDraftIDs = { [weak self] in self?.openDraftIDs }
        sidebar.onResumeDraft = { [weak self] project, key in self?.resumeDraft(project, key: key) }
        sidebar.onNewThread = { [weak self] project in self?.startFreshDraft(project) }
        sidebar.onRename = { [weak self, commands] thread, title in
            self?.performAction { try await commands.rename(threadID: thread.id, title: title) }
        }
        sidebar.onReorder = { [commands] id, pinned, key in
            try await commands.reorder(threadID: id, pinned: pinned, orderKey: key)
        }
        sidebar.onTriage = { [weak self, commands] thread, action in
            switch action {
            case .archive(let archive):
                try await commands.setArchived(threadID: thread.id, archived: archive)
                if archive, self?.chat?.threadID == thread.id { self?.showPlaceholder(); self?.recordSelection(nil) }
            case .pin(let value): try await self?.pin(thread, pinned: value)
            case .settle(let value): try await commands.setSettled(thread, settled: value)
            case .snooze(let until): try await commands.snooze(threadID: thread.id, until: until)
            case .markUnread: try await commands.markUnread(threadID: thread.id)
            case .markRead: try await commands.visit(threadID: thread.id, opened: false)
            }
        }
    }

    func pin(_ thread: ThreadSummary, pinned: Bool) async throws {
        guard pinned, !thread.isPinned else {
            try await commands.setPinned(thread, pinned: pinned)
            return
        }
        // Several pins can finish before the next coalesced sidebar update.
        var order = SidebarOrder.topPinKey(in: snapshot.threads)
        if let pendingPin, let next = SidebarOrder.between(nil, pendingPin.key) {
            order = min(next, order ?? next)
        }
        pendingPin = order.map { (thread.id, $0) }
        do { try await commands.setPinned(thread, pinned: true, newOrder: order) }
        catch {
            if pendingPin?.id == thread.id { pendingPin = nil }
            throw error
        }
    }

    private func showPlaceholder() {
        closeInspector()
        threadTools = nil
        selectedChat = nil
        sidebar.select(threadID: nil)
        let empty = UIViewController()
        empty.navigationItem.leftBarButtonItem = detailReturnButton
        empty.view.backgroundColor = .black
        var config = UIContentUnavailableConfiguration.empty()
        config.image = UIImage(systemName: "bubble.left.and.text.bubble.right")
        config.text = String(localized: "Select a thread")
        if canWrite {
            config.button.title = String(localized: "New thread")
            config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.composeFromList() }
        }
        empty.contentUnavailableConfiguration = config
        detailNavigation.setViewControllers([empty], animated: false)
        if isViewLoaded, !(parent is MachinePane) { show(.primary) }
    }

    func newProject() {
        let form = NewProjectViewController(rpc: rpc, projects: snapshot.projects, permissions: environment.permissions, catalog: catalog) { [weak self] id in
            self?.pendingProject = id
            self?.openPendingProject()
        }
        present(UINavigationController(rootViewController: form), animated: true)
    }

    private func openPendingProject() {
        guard let pendingProject, let project = snapshot.projects.first(where: { $0.id == pendingProject }) else { return }
        self.pendingProject = nil
        newThread(project)
    }

    var openChats: [ChatController] {
        (detailNavigation.viewControllers + (inspector?.viewControllers ?? [])).compactMap { $0 as? ChatController }
    }

    func hasReplacement(for page: ChatController, sentTo threadID: String? = nil) -> Bool {
        openChats.contains { other in
            other !== page && (other.draftID == page.draftID || (threadID != nil && other.threadID == threadID))
        }
    }

    func project(_ id: String) -> Project? { snapshot.projects.first { $0.id == id } }

    @discardableResult
    func open(_ thread: ThreadSummary, linked: Bool = false) -> ChatController? {
        cancelOpening()
        guard let project = project(thread.projectId) else { reportFailure(WorkspaceError.unavailable); return nil }
        let existing = openChats.first { $0.threadID == thread.id }
        let target = existing ?? ChatController(workspace: self, project: project, thread: thread)
        showChat(target, linked: linked)
        return target
    }

    func newThread(_ project: Project, text: String? = nil, linked: Bool = false) {
        cancelOpening()
        let next = openChats.first { $0.threadID == nil && $0.newDraftKey == nil && $0.project.id == project.id }
            ?? ChatController(workspace: self, project: project, thread: nil)
        showChat(next, linked: linked)
        if let text { next.insert(text) }
    }

    func showChat(_ controller: ChatController, linked: Bool) {
        saveReadingPosition()
        restoredSelection = true
        if let inspector, sideChat != nil, inspector.viewControllers.contains(controller) {
            inspector.popToViewController(controller, animated: linked && UIView.areAnimationsEnabled)
            if !linked { moveToMain(controller, replacing: true) }
            else { showFoldedChat() }
            return
        }
        if linked, chat != nil, controller.threadID != nil,
           !detailNavigation.viewControllers.contains(controller), sideChat != nil || canShowBesideChat {
            if let inspector, sideChat != nil {
                inspector.pushViewController(controller, animated: UIView.areAnimationsEnabled)
                showFoldedChat()
            } else {
                let nav = WorkspaceColumn(rootViewController: controller)
                controller.sideClose = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
                    self?.closeInspector()
                })
                presentInspector(nav)
            }
            return
        }
        if sideChat != nil { closeInspector() }
        let visible = chat?.viewIfLoaded?.window != nil
        if linked, chat != nil {
            if detailNavigation.viewControllers.contains(controller) {
                detailNavigation.popToViewController(controller, animated: UIView.areAnimationsEnabled)
            } else {
                detailNavigation.pushViewController(controller, animated: UIView.areAnimationsEnabled)
            }
        } else {
            detailNavigation.setViewControllers([controller], animated: false)
        }
        showing(controller)
        if !linked || !visible { revealChat() }
    }

    // Tools need the inspector column. Move the actual conversation and its Back
    // stack to the main column before giving that space to a file or terminal.
    func moveToMain(_ controller: ChatController, replacing: Bool = false, then action: @escaping () -> Void = {}) {
        if chat === controller { action(); return }
        guard let nav = inspector, sideChat === controller else { return }
        let stack = replacing ? [controller] : nav.viewControllers.compactMap { $0 as? ChatController }
        closeInspector { [weak self] in
            guard let self else { return }
            nav.setViewControllers([UIViewController()], animated: false)
            for chat in stack { chat.sideClose = nil }
            let previous = replacing ? [] : detailNavigation.viewControllers
            detailNavigation.setViewControllers(previous + stack, animated: false)
            showing(controller)
            revealChat()
            action()
        }
    }

    // A collapsed split can reparent the chat while the detail stack is offscreen.
    func showing(_ controller: ChatController) {
        guard sideChat === controller || (chat === controller && selectedChat !== controller) else { return }
        if let current = project(controller.project.id) { controller.updateProject(current) }
        controller.setConnectionMessage(connectionMessage)
        guard chat === controller else { return }
        selectedChat = controller
        closeInspector()
        threadTools = nil
        recordSelection(controller.threadID)
    }

    func selectCreated(_ id: String, from controller: ChatController) {
        guard chat === controller else { return }
        recordSelection(id)
    }

    private func recordSelection(_ id: String?) {
        guard !stopped else { return }
        sidebar.select(threadID: id)
        sessions?.changed(self)
        if let id, let thread = chat?.thread, thread.id == id {
            HomeShortcuts.update(environment: environment, thread: thread)
        }
        UserDefaults.standard.set(id, forKey: selectionKey)
    }

    func restoreReadingPosition(of chat: ChatController) {
        if let id = chat.threadID, let bookmark = bookmarks[id] { chat.timeline.restore(bookmark) }
    }

    func saveReadingPosition() {
        if let chat { saveReadingPosition(of: chat) }
        if let sideChat { saveReadingPosition(of: sideChat) }
    }

    func saveReadingPosition(of chat: ChatController) {
        guard !stopped, let id = chat.threadID, chat.detail != nil else { return }
        bookmarks[id] = chat.timeline.bookmark
    }

    func returnedToList(from controller: ChatController) {
        // A collapse temporarily detaches the detail while UIKit reparents it.
        // Check the settled hierarchy before treating disappearance as Back.
        DispatchQueue.main.async { [weak self, weak controller] in
            guard let self, let controller, chat === controller, isCollapsed,
                  controller.viewIfLoaded?.window == nil, primaryNavigation.viewIfLoaded?.window != nil else { return }
            saveReadingPosition()
            showPlaceholder()
            recordSelection(nil)
        }
    }

    func revealChat() {
        show(.secondary)
        if !isCollapsed && (geometry?.overlay == true || displayMode == .oneOverSecondary) { hide(.primary) }
    }

    func showTool(_ action: WorkspaceAction, replacing: Bool = false, make: () -> UIViewController) {
        guard let chat else { return }
        let nav = threadTools ?? ThreadTools(workspace: self)
        threadTools = nav
        nav.select(action, context: .init(thread: chat.threadID, directory: chat.cwd), replacing: replacing, make: make)
        presentInspector(nav)
    }

    func showInspector(_ controller: UIViewController) {
        let close = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.closeInspector()
        })
        controller.navigationItem.leftBarButtonItem = close
        presentInspector(WorkspaceColumn(rootViewController: controller))
    }

    func presentInspector(_ nav: WorkspaceColumn, animated: Bool = true) {
        inspector = nav
        foldedChat = nil
        if #available(iOS 26, *), canShowBesideChat {
            if viewController(for: .inspector) === nav, isShowing(.inspector) { return }
            updateSidebar()
            if viewController(for: .inspector) !== nav { setViewController(nav, for: .inspector) }
            show(.inspector)
        } else if presentedViewController == nil {
            nav.sheetPresentationController?.prefersGrabberVisible = true
            nav.presentationController?.delegate = self
            present(nav, animated: animated) { [weak self, weak nav] in
                guard let self, let nav, self.inspector === nav, self.canShowBesideChat else { return }
                self.adaptInspector()
            }
        }
    }

    func restoreAfterVisit() {
        geometry = nil
        preferredDisplayMode = savedSidebarMode ?? wideSidebarMode
        view.setNeedsLayout()
    }

    private func updateSidebar() {
        guard let geometry else { return }
        if parent is MachinePane {
            preferredDisplayMode = .secondaryOnly
            return
        }
        // Both the floating sidebar and a narrow two-column layout temporarily
        // override the user's choice. Keep it across transitions between them.
        let hideForInspector = inspector != nil && geometry.supportsInspectorColumn && !geometry.roomForThree
        if geometry.overlay || hideForInspector {
            if savedSidebarMode == nil {
                savedSidebarMode = geometry.overlay ? wideSidebarMode
                    : (!isCollapsed && displayMode == .secondaryOnly ? .secondaryOnly : .oneBesideSecondary)
            }
            preferredSplitBehavior = geometry.overlay ? .overlay : .tile
            preferredDisplayMode = geometry.overlay && chat == nil ? .oneOverSecondary : .secondaryOnly
        } else {
            preferredSplitBehavior = .tile
            if let savedSidebarMode {
                self.savedSidebarMode = nil
                preferredDisplayMode = savedSidebarMode
            }
        }
    }

    func closeInspector(completion: (() -> Void)? = nil) {
        if let sideChat { saveReadingPosition(of: sideChat) }
        let presented = presentedViewController === inspector ? inspector : nil
        inspector = nil
        if #available(iOS 26, *), viewController(for: .inspector) != nil {
            let close = { [weak self] in
                guard let self, self.inspector == nil else { return }
                self.hide(.inspector)
                self.setViewController(nil, for: .inspector)
                self.updateSidebar()
            }
            if transitionCoordinator?.animate(alongsideTransition: nil, completion: { _ in close() }) != true { close() }
        } else { updateSidebar() }
        if let presented, !presented.isBeingDismissed, presented.presentingViewController != nil {
            presented.dismiss(animated: true, completion: completion)
        } else { completion?() }
    }

    private func subscribe() {
        guard !stopped else { return }
        tasks.forEach { $0.cancel() }
        let canRead = environment.permissions.contains("orchestration:read")
        shellError = canRead ? nil : String(localized: "No permission to read threads")
        catalogError = nil
        tasks = [
            Task { [weak self, rpc] in
                for await status in await rpc.statusUpdates() {
                    guard !Task.isCancelled, let self else { return }
                    needsAccount = false
                    switch status {
                    case .connected: connected = true; transportError = nil
                    case .connecting: connected = false; transportError = String(localized: "Connecting…")
                    case .disconnected(let message, let signIn):
                        connected = false
                        needsAccount = signIn
                        transportError = message
                    case .closed: return
                    }
                    updateStatus()
                }
            },
            Task { [weak self, data] in
                guard canRead else { return }
                do {
                    for try await value in await data.shell() {
                        guard !Task.isCancelled, let self else { return }
                        let cacheChanged = snapshot.isCached != value.isCached
                        receivedShell = true
                        snapshot = value
                        if let pendingPin, value.threads.contains(where: {
                            $0.id == pendingPin.id && $0.raw["pinOrderKey"].string == pendingPin.key
                        }) { self.pendingPin = nil }
                        linkReview?.update(projects: projects, threads: value.threads, catalog: catalog)
                        sidebar.display(value)
                        sessions?.changed(self)
                        let writable = canWrite && !value.isCached
                        if sidebar.canWrite != writable { sidebar.canWrite = writable }
                        if pendingCompose && !value.isCached { follow(.compose) }
                        if let target = pendingThread { openThread(target) }
                        if let chat, let project = project(chat.project.id) { chat.updateProject(project) }
                        if let sideChat, let project = project(sideChat.project.id) { sideChat.updateProject(project) }
                        if cacheChanged { updateStatus() }
                        restoreIfNeeded()
                        openPendingProject()
                        sharedItems?.workspaceChanged()
                    }
                } catch {
                    guard !Task.isCancelled else { return }
                    self?.shellError = error.localizedDescription
                    self?.updateStatus()
                }
            },
            Task { [weak self, commands] in
                do {
                    for try await value in commands.catalogUpdates() {
                        guard !Task.isCancelled, let self else { return }
                        catalog = value
                        sidebar.scratchWorkspaceRoot = value.scratchWorkspaceRoot
                        sidebar.hiddenTags = value.hiddenThreadTags
                        sidebar.tagSettingsUnavailable = false
                        sessions?.changed(self)
                        if pendingCompose { follow(.compose) }
                        restoreIfNeeded()
                        linkReview?.update(projects: projects, threads: snapshot.threads, catalog: value)
                        sharedItems?.workspaceChanged()
                        chat?.refreshComposer()
                        sideChat?.refreshComposer()
                    }
                } catch {
                    guard !Task.isCancelled else { return }
                    self?.catalogError = error.localizedDescription
                    self?.sidebar.tagSettingsUnavailable = true
                    if self?.pendingCompose == true { self?.follow(.compose) }
                    self?.restoreIfNeeded()
                    self?.updateStatus()
                }
            }
        ]
    }

    private func restoreIfNeeded() {
        guard !stopped, viewIfLoaded?.window != nil, !restoredSelection, receivedShell, sidebar.hasTagSettings || catalogError != nil else { return }
        if let id = UserDefaults.standard.string(forKey: selectionKey),
           !snapshot.isCached || snapshot.cachedThreadIDs.contains(id),
           let thread = sidebar.visibleThreads(snapshot.threads).first(where: { $0.id == id }) {
            open(thread)
        }
        if !snapshot.isCached { restoredSelection = true }
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        if threadTools?.viewIfLoaded?.window == nil { threadTools = nil }
        Task { [data] in await data.releaseRecentThreads() }
    }

    private func updateStatus() {
        updateWorkspaceButtons()
        threadTools?.updateButtons()
        sidebar.statusMessage = transportError ?? shellError ?? catalogError ?? cachedMessage
        sessions?.changed(self, status: true)
        chat?.setConnectionMessage(connectionMessage)
        sideChat?.setConnectionMessage(connectionMessage)
    }

    private var cachedMessage: String? { snapshot.isCached ? String(localized: "Showing saved threads") : nil }
    var connectionMessage: String? { transportError ?? catalogError ?? cachedMessage }
    var showingCache: Bool { snapshot.isCached }

    func retry() {
        if needsAccount { onReconnect?(); return }
        wake()
        if shellError != nil || catalogError != nil { subscribe(); updateStatus() }
        chat?.retryIfNeeded()
        sideChat?.retryIfNeeded()
    }

    func wake() { Task { [rpc] in await rpc.wake() } }

    func stop() {
        guard !stopped else { return }
        stopped = true
        if besideMachine != nil { closeInspector() }
        if parentMachine?.besideMachine === self { parentMachine?.closeInspector() }
        if let child = presentedViewController as? WorkspaceController, child.sessions == nil { child.stop() }
        cancelOpening()
        tasks.forEach { $0.cancel() }
        for page in openChats { page.stop() }
        Task { [rpc] in await rpc.close() }
    }

    func skipRestoration() { restoredSelection = true }

    override var keyCommands: [UIKeyCommand]? {
        guard presentedViewController == nil else { return nil }
        var keys = [UIKeyCommand(title: String(localized: "Command palette"), action: #selector(showPalette),
                                 input: "k", modifierFlags: .command)]
        if parentMachine != nil {
            keys.append(UIKeyCommand(title: String(localized: "Close"), action: #selector(closeVisit),
                                     input: "w", modifierFlags: .command))
        }
        for action in availableActions {
            guard let (key, modifiers) = action.shortcut, !(action == .search && chat != nil) else { continue }
            keys.append(UIKeyCommand(title: action.label.title, action: #selector(runCommand(_:)), input: key,
                                     modifierFlags: modifiers, propertyList: action.rawValue))
        }
        for number in 1...9 {
            keys.append(UIKeyCommand(title: String(localized: "Go to thread \(number)"), action: #selector(jump(_:)),
                                     input: String(number), modifierFlags: .command))
        }
        return keys
    }

    @objc private func runCommand(_ command: UIKeyCommand) {
        guard let id = command.propertyList as? String, let action = WorkspaceAction(rawValue: id) else { return }
        run(action)
    }

    @objc private func jump(_ command: UIKeyCommand) {
        guard let key = command.input, let number = Int(key) else { return }
        if let inbox { inbox.jumpToThread(at: number - 1) }
        else { sidebar.jumpToThread(at: number - 1) }
    }
}
