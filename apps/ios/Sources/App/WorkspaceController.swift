import UIKit

// A centered menu on a trailing button can cover both sides of Duo.
final class TrailingMenuButton: UIButton {
    override func menuAttachmentPoint(for configuration: UIContextMenuConfiguration) -> CGPoint {
        var point = super.menuAttachmentPoint(for: configuration)
        point.x = effectiveUserInterfaceLayoutDirection == .rightToLeft ? bounds.minX : bounds.maxX
        return point
    }
}

// A popover can leave covered file or machine rows in the accessibility tree.
final class AlertPresentingTable: UITableView {
    override var accessibilityElementsHidden: Bool {
        get { super.accessibilityElementsHidden || (delegate as? UIViewController)?.presentedViewController is UIAlertController }
        set { super.accessibilityElementsHidden = newValue }
    }
}

extension UIViewController {
    var enclosingWorkspace: WorkspaceController? {
        var current: UIViewController? = self
        while let page = current {
            if let tools = page as? ThreadTools { return tools.source?.workspace }
            if let workspace = page as? WorkspaceController { return workspace }
            current = page.parent ?? page.presentingViewController
        }
        return nil
    }

    func rememberToolPosition() {
        guard let tools = navigationController as? ThreadTools, tools.topViewController === self else { return }
        tools.activeSource?.workspace?.rememberTool()
    }

    func presentWorkspaceSheet(_ root: UIViewController, completion: (() -> Void)? = nil) {
        let navigation = HorizontalNavigation(rootViewController: root)
        if root is PaneTextForm { navigation.sheetPresentationController?.detents = [.medium(), .large()] }
        if let workspace = enclosingWorkspace {
            // The conversation moves to the leading side when a tool opens beside it.
            let fromChat = self is ChatController || parent is ChatController
            var fromTool = navigationController.map(workspace.ownsInspector) == true
            #if canImport(UIKit, _version: 9127.0.85)
            if #available(iOS 27.1, *), navigationController?.sheetPresentationController?.preferredPlacement == .trailing {
                fromTool = true
            }
            #endif
            workspace.placeSheet(navigation, leading: fromChat ? workspace.hasInspector : !fromTool)
        }
        present(navigation, animated: true, completion: completion)
    }

    func paneConfirmation(title: String, message: String? = nil, cancel: String = String(localized: "Cancel")) -> UIAlertController {
        let alert = paneAlert(title: title, message: message)
        // UIKit removes cancel-style buttons from a popover. Keep an explicit way out on Duo.
        alert.addAction(UIAlertAction(title: cancel, style: alert.preferredStyle == .actionSheet ? .default : .cancel))
        return alert
    }

    func paneAlert(title: String?, message: String? = nil) -> UIAlertController {
        // Anchor on the cover too. A centered alert stays across the hinge after unfolding.
        let navigation = self as? UINavigationController ?? navigationController ?? (self as? WorkspaceController)?.chat?.navigationController
        guard enclosingWorkspace?.hasHinge == true,
              let bar = navigation?.navigationBar, bar.window != nil else {
            return UIAlertController(title: title, message: message, preferredStyle: .alert)
        }
        let alert = UIAlertController(title: title, message: message, preferredStyle: .actionSheet)
        let popover = alert.popoverPresentationController
        popover?.sourceView = bar
        popover?.sourceRect = CGRect(x: bar.bounds.midX, y: bar.bounds.midY, width: 1, height: 1)
        popover?.permittedArrowDirections = .up
        return alert
    }
}

final class WorkspaceController: UISplitViewController, UISplitViewControllerDelegate {
    #if canImport(UIKit, _version: 9127.0.85)
    // Keep the navigation bar with its column through a fold.
    @available(iOS 27.1, *)
    override var preferredVerticalBarBehavior: UIVerticalBarBehavior { .disabled }
    @available(iOS 27.1, *)
    override var childForPreferredVerticalBarBehavior: UIViewController? { nil }
    #endif

    private(set) var preferredEnvironment: SavedEnvironment
    var machineHeading: (name: String, suffix: String?)? {
        didSet { sidebar.environmentName = machineName }
    }
    var machineName: String { machineHeading?.name ?? preferredEnvironment.name }

    func preferActiveRoute(_ route: SavedEnvironment, replacing previous: SavedEnvironment) async throws {
        guard let sessions, sessions.machine(route.id) === self, preferredEnvironment == previous,
              environment == route, let socketID else { throw EnvironmentAuthError.routeChanged }
        let kept = try await rpc.preferActiveRoute(route, replacing: previous, on: socketID)
        guard sessions.machine(route.id) === self else { throw EnvironmentAuthError.routeChanged }
        preferredEnvironment = route
        sessions.save(route, reconnect: !kept)
    }

    private(set) var environment: SavedEnvironment
    let rpc: RPCClient
    let data: WorkspaceData
    let commands: ChatCommands
    var canWrite: Bool { environment.permissions.contains("orchestration:operate") }
    var shellReady: Bool { connected && snapshot.synchronizedSocketID == socketID && shellError == nil && !stopped }
    var canOperate: Bool { canWrite && shellReady }
    var catalogReady: Bool { socketID != nil && catalog?.synchronizedSocketID == socketID && catalogError == nil }
    var catalogProblem: String? { transportError ?? catalogError }
    var onSettings: (() -> Void)?
    var onReconnect: (() -> Void)?
    var onRoutes: (() -> Void)?
    var onSwitch: ((SavedEnvironment, WorkspaceRoute?) -> Void)?
    weak var sessions: WorkspaceSessions?
    weak var parentMachine: WorkspaceController? {
        didSet {
            sidebar.returnButton = visitCloseButton()
            if !hasConversation { detailNavigation.topViewController?.navigationItem.leftBarButtonItem = visitCloseButton() }
            for page in openChats { page.visitReturnButton = visitCloseButton() }
        }
    }
    private var primaryNavigation = WorkspaceColumn()
    var inbox: MachinesViewController? { primaryNavigation.viewControllers.first as? MachinesViewController }
    var threadList: ThreadListViewController { inbox ?? sidebar }
    private(set) var inboxDestination: ThreadDestination?
    private var incomingChat: ChatController?
    var changingWorkspace: String? {
        didSet {
            if let chat, let id = chat.threadID, id == changingWorkspace || id == oldValue { chat.refreshComposer() }
        }
    }

    // The shared inbox moves with the window root. Attach it before pushing
    // the selected chat, including when this machine last showed another chat.
    func prepareInboxSelection(_ destination: ThreadDestination) {
        skipRestoration()
        inboxDestination = destination
        incomingChat = nil
        if shellReady, environment.permissions.contains("orchestration:read"),
           let thread = sidebar.displayedShell.threads.first(where: { $0.id == destination.id }),
           !sidebar.visibleThreads([thread]).isEmpty, let project = project(thread.projectId) {
            incomingChat = prepareChat(thread, in: project)
        }
        if isViewLoaded { UIView.performWithoutAnimation { show(.primary) } }
    }

    func prepareChat(_ thread: ThreadSummary, in project: Project) -> ChatController? {
        guard !openChats.contains(where: { $0.threadID == thread.id }) else { return nil }
        let page = makeChat(thread, in: project)
        page.prepareThread()
        return page
    }

    func setInbox(_ inbox: MachinesViewController?) {
        let root: UIViewController = inbox ?? sidebar
        guard primaryNavigation.viewControllers.first !== root else { return }
        primaryNavigation.setViewControllers([root] + primaryNavigation.viewControllers.dropFirst(), animated: false)
    }

    func releaseInbox(to next: WorkspaceController?) {
        // Keep the visible list and its bars together during a compact push.
        // A navigation stack with detail pages still belongs to its machine.
        if let next, next.inboxDestination != nil, isCollapsed, inbox != nil,
           primaryNavigation.viewControllers.count == 1, next.primaryNavigation.viewControllers.count <= 1 {
            let shared = primaryNavigation
            primaryNavigation = WorkspaceColumn()
            setViewController(primaryNavigation, for: .primary)
            next.primaryNavigation = shared
            next.setViewController(shared, for: .primary)
            return
        }
        // The combined list is moving to the next window root. Avoid loading
        // an outgoing machine's own list just to remove it in the same turn.
        guard inbox != nil, primaryNavigation.viewControllers.count == 1 else { setInbox(nil); return }
        primaryNavigation.setViewControllers([], animated: false)
    }

    func composeFromList() {
        if inbox != nil { sessions?.compose() } else { sidebar.newThread() }
    }
    let sidebar = SidebarViewController()
    private let secondaryNavigation = WorkspaceColumn()
    private var detailNavigation: WorkspaceColumn { columns?.main ?? secondaryNavigation }
    var chat: ChatController? { detailNavigation.topViewController as? ChatController }
    private var hasConversation: Bool { detailNavigation.viewControllers.first is ChatController }
    private weak var selectedChat: ChatController?
    private let bookmarks: ReadingPositions
    private var recentText: [(id: String, rows: [String: TimelineText])] = []
    private var geometry: WorkspaceGeometry?
    private(set) var hasHinge = false {
        didSet {
            guard hasHinge, !oldValue, !traitOverrides.contains(UITraitHorizontalSizeClass.self) else { return }
            // Collapsing a split with the keyboard up retains keyboard hosts on each
            // display change. Keep the split and overlay the list on the cover.
            traitOverrides.horizontalSizeClass = .regular
        }
    }
    private var savedSidebarMode: DisplayMode?
    private var wideSidebarMode: DisplayMode = .oneBesideSecondary
    private var columns: ChatColumns?
    private lazy var toolReturn = ToolReturnGesture(workspace: self)
    private var lastReview: (project: Project, column: WorkspaceColumn)?
    private var lastUsage: WorkspaceColumn?
    private var inspector: WorkspaceColumn? { columns?.inspector }
    var hasInspector: Bool { inspector != nil }
    private var waitingTools: ThreadTools? {
        guard let tools = inspector as? ThreadTools, tools.selected == nil else { return nil }
        return tools
    }

    func dismissWaitingTools() {
        if waitingTools != nil { closeInspector(keepingBookmark: true) }
    }

    private weak var parkedTool: ThreadTools?
    // Keep a few editors and their Undo history without retaining whole conversations.
    private var recentTools: [(project: String, tools: ThreadTools)] = []
    var recentFiles: [String: RecentFile] = [:]
    var visibleRecentThreads = Set<RecentChatID>()
    let webhookCopies = ScheduledTasksViewController.WebhookCopies()
    let mcpSignIns = MCPSignIns()

    var retainedTools: [ThreadTools] {
        openChats.compactMap(\.threadTools) + recentTools.map(\.tools)
    }

    func retainedProject(for tools: ThreadTools) -> String? {
        openChats.first { $0.threadTools === tools }?.project.id
            ?? recentTools.first { $0.tools === tools }?.project
    }

    func forgetDraft(_ id: String) {
        recentTools.removeAll { $0.tools.context?.target == .draft(id) }
        sessions?.finishDraft(id)
    }

    var hiddenTool: WorkspaceAction? {
        if let columns { return columns.hiddenTool }
        return parkedTool?.source === chat ? parkedTool?.selected : nil
    }

    func parkTool() {
        // Restore UIKit's Back stack before the user can leave the thread.
        rememberTool()
        parkedTool = inspector as? ThreadTools
        closeInspector(keepingBookmark: true)
    }

    func resumeTool() {
        ((inspector ?? parkedTool)?.topViewController as? SourceFileViewController)?.resumeFromChat()
        if let columns { columns.showTool() }
        else if let parkedTool, parkedTool.source === chat { presentInspector(parkedTool) }
    }
    var canShowInspector: Bool {
        if #available(iOS 26, *) { return !isCollapsed && geometry?.supportsInspectorColumn == true }
        return false
    }

    func placeSheet(_ page: UIViewController, leading: Bool = true) {
        #if canImport(UIKit, _version: 9127.0.85)
        // Choose the side even on the cover display. The phone can unfold with the sheet open.
        guard #available(iOS 27.1, *), hasHinge,
              let sheet = page.sheetPresentationController else { return }
        sheet.preferredPlacement = leading ? .leading : .trailing
        sheet.prefersPageSizing = false
        page.preferredContentSize = CGSize(width: 448, height: 720)
        #endif
    }

    private func displayColumns() {
        if !canShowInspector, waitingTools != nil {
            closeInspector(keepingBookmark: true)
            return
        }
        // The cover can lay out before the hinge callback. Rotating the
        // inner screen keeps both dimensions wide enough for two columns.
        if hasHinge, !canShowInspector, min(view.bounds.width, view.bounds.height) < 600,
           let composer = chat?.composer, composer.hasFocus {
            columns?.rememberPane(composer.viewIfLoaded)
        }
        columns?.display(trailingWidth: canShowInspector ? geometry?.inspector : nil)
        // A cold launch on the cover can finish syncing before the first wide layout.
        if pendingTool != nil, canShowInspector {
            Task { [weak self] in self?.restoreToolIfReady() }
        }
    }

    func revealConversation() {
        closeInspector()
        revealChat()
    }

    func showThreadList() {
        let file = chat?.threadTools?.topViewController as? SourceFileViewController
        file?.rememberEditorFocus(openingSidebar: !isCollapsed)
        view.endEditing(true)
        if isCollapsed, hasInspector { parkTool() }
        show(.primary)
    }

    func splitViewController(_ svc: UISplitViewController, willChangeTo mode: DisplayMode) {
        updateSidebarAccessibility(mode)
        // Closing the sidebar overlay can skip the column visibility callbacks.
        if mode == .secondaryOnly {
            (chat?.threadTools?.topViewController as? SourceFileViewController)?.sidebarDismissed()
        }
    }

    var sidebarCoversChat: Bool { !isCollapsed && displayMode == .oneOverSecondary }

    private func updateSidebarAccessibility(_ mode: DisplayMode) {
        let overlay = !isCollapsed && mode == .oneOverSecondary
        if let list = primaryNavigation.viewIfLoaded, list.accessibilityViewIsModal != overlay {
            list.accessibilityViewIsModal = overlay
        }
        if let detail = secondaryNavigation.viewIfLoaded, detail.accessibilityElementsHidden != overlay {
            detail.accessibilityElementsHidden = overlay
        }
    }

    override func accessibilityPerformEscape() -> Bool {
        guard sidebarCoversChat, hasConversation || hasInspector else { return super.accessibilityPerformEscape() }
        hide(.primary)
        return true
    }

    func ownsInspector(_ navigation: UINavigationController) -> Bool { inspector === navigation }
    func isMainRoot(_ page: ChatController) -> Bool { detailNavigation.viewControllers.first === page }

    private var tasks: [Task<Void, Never>] = []
    private var configurationTask: Task<Void, Never>?
    var offlineSends: [String: Task<Void, Never>] = [:]
    var forceStopping = Set<String>() {
        didSet {
            guard oldValue != forceStopping else { return }
            updatePressure()
            chat?.updateStopNotice()
        }
    }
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
    private var disconnectReason: RPCClient.DisconnectReason?
    var waitingForInitialShell: Bool {
        disconnectReason == nil && shellError == nil && (!shellReady || (!sidebar.hasTagSettings && catalogError == nil))
    }
    var requiresSignIn: Bool { disconnectReason == .signIn }
    var canReadAloud: Bool { !stopped && !requiresSignIn }
    var isReconnecting: Bool { disconnectReason == .reconnecting }
    private var pendingProject: String?
    private var pendingPin: (id: String, key: String)?
    private var restoredSelection = false
    private var launchPreview: Task<ShellSnapshot?, Never>?
    private var repositoryLookup: Task<Void, Never>?
    private var pendingTool: ToolBookmark? {
        didSet {
            repositoryLookup?.cancel()
            repositoryLookup = nil
            if pendingTool == nil { dismissWaitingTools() }
        }
    }
    private let savedToolPages: SavedPages
    private var selectionKey: String { "openThread/" + environment.id }
    private var savedThreadID: String? { UserDefaults.standard.string(forKey: selectionKey) }
    var restoringThreadID: String? { restoredSelection ? nil : savedThreadID }
    private(set) var configuration: ChatCommands.Configuration?
    var catalog: ProviderCatalog? { configuration?.catalog }
    var hostPressure: HostPressure? { catalogReady && !stopped ? configuration?.pressure : nil }
    private var transportError: String?
    private var shellError: String?
    private var catalogError: String?
    private(set) var socketID: Int? {
        didSet {
            if socketID != oldValue { NotificationCenter.default.post(name: ProjectThreadDefaults.didChange, object: self) }
        }
    }
    var connected: Bool { socketID != nil }

    init(environment: SavedEnvironment, preparingLaunch: Bool = false, reviewRouting: ReviewRouting? = nil) {
        preferredEnvironment = environment
        self.environment = environment
        bookmarks = ReadingPositions(environmentID: environment.id)
        savedToolPages = SavedPages(.tools, environment.id)
        let rpc = RPCClient(environmentID: environment.id, preferred: environment, reviewRouting: reviewRouting)
        self.rpc = rpc
        let data = WorkspaceData(rpc: rpc, environmentID: environment.id)
        self.data = data
        if preparingLaunch, environment.permissions.contains("orchestration:read"),
           UserDefaults.standard.string(forKey: "openThread/" + environment.id) != nil,
           SidebarTags.load(for: environment.id).hidden != nil {
            launchPreview = Task.detached(priority: .userInitiated) { await data.shellPreview() }
        }
        commands = ChatCommands(rpc: rpc)
        super.init(style: .doubleColumn)
        NotificationCenter.default.addObserver(self, selector: #selector(fileDraftChanged(_:)), name: FileEdits.didChange, object: nil)
        delegate = self
        primaryBackgroundStyle = .sidebar
        preferredDisplayMode = .oneBesideSecondary
        minimumPrimaryColumnWidth = 280
        sidebar.environmentID = environment.id
        sidebar.workspace = data
        sidebar.environmentName = environment.name
        sidebar.attach(self)
        sidebar.navigationItem.backButtonDisplayMode = .minimal
        sidebar.destinations = { [weak self] in self?.destinations() }
        wireSidebar()
        primaryNavigation.setViewControllers([sidebar], animated: false)
        setViewController(primaryNavigation, for: .primary)
        showPlaceholder()
        setViewController(detailNavigation, for: .secondary)
    }

    required init?(coder: NSCoder) { fatalError() }

    // Choose the saved conversation before UIKit draws the inbox. Never wait
    // for a connection, and let a live shell supersede the disk preview.
    func prepareForLaunch() async {
        defer { launchPreview = nil }
        guard savedThreadID != nil, sidebar.hasTagSettings, !receivedShell,
              environment.permissions.contains("orchestration:read") else { return }
        let preview: ShellSnapshot?
        if let launchPreview { preview = await launchPreview.value }
        else { preview = await data.shellPreview() }
        guard let saved = preview, !Task.isCancelled, !stopped, !receivedShell else { return }
        receivedShell = true
        snapshot = saved
        sidebar.display(saved)
        refreshThreadHistory()
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        if !restoredSelection { UIView.performWithoutAnimation { restoreIfNeeded() } }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        setForeground(view.window?.windowScene?.activationState == .foregroundActive)
        if let inboxDestination {
            self.inboxDestination = nil
            openThread(inboxDestination, fromList: true)
            incomingChat = nil
        }
        restoreIfNeeded()
        checkSharedItems()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        (inspector as? ThreadTools)?.localPreview?.stop()
        inboxDestination = nil
        incomingChat = nil
        setForeground(false)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        view.addGestureRecognizer(toolReturn)
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            view.addInteraction(UIHingeInteraction { [weak self] _, update in
                guard let self, let hinge = update.hinge else { return }
                // Handle the close before UIKit can move keyboard focus.
                if hinge.status == .closed, let composer = chat?.composer, composer.hasFocus {
                    columns?.rememberPane(composer.viewIfLoaded)
                }
                guard !hasHinge else { return }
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

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        toolReturn.cancelReturn()
        // A display change can interrupt the keyboard before the next draft flush.
        ComposerDrafts.persist()
        super.viewWillTransition(to: size, with: coordinator)
    }

    private func measureWorkspace() -> (layout: WorkspaceGeometry, hinge: Bool) {
        var hinge = hasHinge
        var division: CGRect?
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            // The inner display can lay out before the first hinge update.
            let folds = view.reservedRegions(kind: .division, options: .includeInactive)
            if !folds.isEmpty { hinge = true }
            division = folds.first(where: { $0.isActive })?.frame
        }
        #endif
        return (WorkspaceGeometry(size: view.bounds.size, insets: view.safeAreaInsets,
                                  hinge: hinge, division: division,
                                  rightToLeft: view.effectiveUserInterfaceLayoutDirection == .rightToLeft), hinge)
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let (next, hinge) = measureWorkspace()
        if hinge && !hasHinge { hasHinge = true }
        guard next != geometry, view.bounds.width > 0 else { return }
        let firstLayout = geometry == nil
        geometry = next
        // Size the saved chat once on Duo. Keep the other pane empty until the
        // live subscription confirms the checkout and current permissions.
        if firstLayout, hasHinge, canShowInspector, let pendingTool, chat != nil,
           !hasInspector, disconnectReason == nil, shellError == nil {
            let action: WorkspaceAction = switch pendingTool.page {
            case .files, .source: .files
            case .changes, .diff: .changes
            case .output: .output
            case .terminal: .terminal
            }
            let tools = ThreadTools(workspace: self)
            let page = UIViewController()
            page.view.backgroundColor = .appBackground
            page.title = action.label.title
            var waiting = UIContentUnavailableConfiguration.empty()
            waiting.secondaryText = String(localized: "Loading…")
            page.contentUnavailableConfiguration = waiting
            tools.setViewControllers([page], animated: false)
            presentInspector(tools)
            return
        }
        updateSidebar()
        displayColumns()
    }

    func splitViewController(_ svc: UISplitViewController, topColumnForCollapsingToProposedTopColumn proposed: Column) -> Column {
        // UIKit moves the detail item into the sidebar stack during collapse.
        // Let both bars participate, then hide the one above the chat and inspector.
        if columns != nil { secondaryNavigation.setNavigationBarHidden(false, animated: false) }
        return inboxDestination != nil || (!hasConversation && columns == nil) ? .primary : .secondary
    }

    func splitViewController(_ svc: UISplitViewController, displayModeForExpandingToProposedDisplayMode proposed: DisplayMode) -> DisplayMode {
        // UIKit asks before layout updates the cached width. Choosing the cover
        // mode here makes the sidebar disappear and appear again on expansion.
        sidebarOverride(in: measureWorkspace().layout) ?? savedSidebarMode ?? wideSidebarMode
    }

    // The list cannot see keyboard changes in the adjacent conversation.
    func updateListInset() {
        let list = threadList
        var overlap: CGFloat = 0
        if !isCollapsed, let chat, chat.isChatVisible, let chatView = chat.viewIfLoaded {
            let keyboard = chatView.keyboardLayoutGuide.layoutFrame
            if !keyboard.isEmpty {
                let top = chatView.convert(keyboard, to: view).minY
                overlap = max(0, view.bounds.maxY - top - view.safeAreaInsets.bottom)
            }
        }
        if list.additionalSafeAreaInsets.bottom != overlap {
            list.additionalSafeAreaInsets.bottom = overlap
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateSidebarAccessibility(displayMode)
        updateListInset()
        // UIKit can hide the sidebar before the first narrow layout. Remember
        // the user's choice while the wide layout is still on screen.
        if !isCollapsed, geometry?.overlay == false, geometry?.pinsSidebar == false,
           savedSidebarMode == nil, transitionCoordinator == nil {
            wideSidebarMode = displayMode == .secondaryOnly ? .secondaryOnly : .oneBesideSecondary
        }
    }

    func splitViewControllerDidCollapse(_ svc: UISplitViewController) {
        if columns != nil { secondaryNavigation.setNavigationBarHidden(true, animated: false) }
        displayColumns()
    }

    func splitViewControllerDidExpand(_ svc: UISplitViewController) {
        // The sidebar can inherit the hidden bar when UIKit separates the stacks.
        primaryNavigation.setNavigationBarHidden(false, animated: false)
        if columns != nil { secondaryNavigation.setNavigationBarHidden(true, animated: false) }
        displayColumns()
    }

    private func wireSidebar() {
        sidebar.onTagVisibilityChange = { [weak self] in
            self?.restoreIfNeeded()
            if let self {
                refreshThreadHistory()
                sessions?.changed(self)
            }
        }
        sidebar.onSelectMessage = { [weak self] thread, query in
            self?.open(thread)
            self?.chat?.find(query, messageID: thread.searchMessageID)
        }
        sidebar.onRetry = { [weak self] in self?.retry() }
        sidebar.onNewProject = { [weak self] in self?.newProject() }
        sidebar.onProjectSettings = { [weak self] project in
            guard let self, sidebar.canWrite, let current = self.project(project.id),
                  current.workspaceRoot.utf8.elementsEqual(project.workspaceRoot.utf8) else { return }
            let settings = ProjectSettingsViewController(owner: self, project: current)
            let navigation = UINavigationController(rootViewController: settings)
            placeSheet(navigation)
            present(navigation, animated: true)
        }
        sidebar.onSelectThread = { [weak self] thread in self?.open(thread) }
        sidebar.onNewThread = { [weak self] project in self?.startFreshDraft(project) }
        sidebar.onReorder = { [commands] id, pinned, key in
            try await commands.reorder(threadID: id, pinned: pinned, orderKey: key)
        }
        sidebar.onTriage = { [weak self, commands] thread, action in
            switch action {
            case .archive(let archive):
                try await commands.setArchived(threadID: thread.id, archived: archive)
                if archive { self?.closeThread(thread.id) }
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

    private func closeThread(_ id: String) {
        recentTools.removeAll { $0.tools.context?.target == .thread(id) }
        saveTool(nil, for: id)
        if chat?.threadID == id { showPlaceholder(); recordSelection(nil) }
        sessions?.forgetThread(id, in: environment.id)
    }

    func deleteThread(_ id: String) async throws {
        let key = environment.id + "/thread/" + id
        guard let draft = ComposerDrafts.readIfValid(key), draft.pendingSend == nil, draft.queue.isEmpty else {
            throw ComposerProblem("Check the previous send before changing this draft.")
        }
        try await commands.deleteThread(id)
        closeThread(id)
        recentText.removeAll { $0.id == id }
        bookmarks[id] = nil
        bookmarks[find: id] = nil
        HomeShortcuts.removeThread(id, in: environment.id)
        sidebar.removeSearchResults([id])
        // Replies typed during deletion are still recoverable under local drafts.
        if !draft.hasUnsentWork, ComposerDrafts.readIfValid(key) == draft {
            ComposerDrafts.save(.init(), for: key)
            ComposerDrafts.persist()
        }
    }

    private func showPlaceholder() {
        closeInspector()
        selectedChat = nil
        sidebar.select(threadID: nil)
        let empty = UIViewController()
        empty.navigationItem.leftBarButtonItem = visitCloseButton()
        empty.view.backgroundColor = .appBackground
        var config = UIContentUnavailableConfiguration.empty()
        config.image = UIImage(named: "T3Mark")
        config.text = String(localized: "Select a thread")
        if canWrite {
            config.button.title = String(localized: "New thread")
            config.button.buttonSize = .large
            config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.composeFromList() }
        }
        empty.contentUnavailableConfiguration = config
        detailNavigation.setViewControllers([empty], animated: false)
        if isViewLoaded { show(.primary) }
    }

    func newProject() {
        let form = NewProjectViewController(rpc: rpc, projects: snapshot.projects, permissions: environment.permissions, catalog: catalog) { [weak self] id in
            self?.pendingProject = id
            self?.openPendingProject()
        }
        form.navigationItem.setTitle(String(localized: "Add project"), machine: machineName)
        presentWorkspaceSheet(form)
    }

    private func openPendingProject() {
        guard let pendingProject, let project = snapshot.projects.first(where: { $0.id == pendingProject }) else { return }
        self.pendingProject = nil
        newThread(project)
    }

    var openChats: [ChatController] {
        detailNavigation.viewControllers.compactMap { $0 as? ChatController }
    }

    func hasReplacement(for page: ChatController, sentTo threadID: String? = nil) -> Bool {
        openChats.contains { other in
            other !== page && (other.draftID == page.draftID || (threadID != nil && other.threadID == threadID))
        }
    }

    func isWorking(on file: String? = nil, in directory: String) -> Bool {
        func overlaps(_ thread: ThreadSummary) -> Bool {
            if file == nil, thread.id == chat?.threadID { return true }
            guard let root = thread.worktreePath ?? project(thread.projectId)?.workspaceRoot else { return true }
            return HostFolder.contains(file: file, in: directory, under: root)
        }
        if snapshot.threads.contains(where: { ($0.isRunning || $0.hasBackgroundWorkInCheckout) && overlaps($0) }) {
            return true
        }
        guard let chat, let thread = chat.thread,
              thread.isRunning || chat.detail?.backgroundTasks.contains(where: ThreadSummary.usesCheckout) == true,
              overlaps(thread) else { return false }
        // A file can cover the chat and stop its subscription. Only a synchronized
        // shell that has caught up with that chat can clear its last running state.
        guard shellReady, let detail = chat.detail, snapshot.sequence >= detail.sequence else { return true }
        return !snapshot.threads.contains { $0.id == thread.id }
    }

    func project(_ id: String) -> Project? { snapshot.projects.first { $0.id == id } }

    @discardableResult
    func open(_ thread: ThreadSummary, linked: Bool = false, prepared: ChatController? = nil) -> ChatController? {
        cancelOpening()
        guard let project = project(thread.projectId) else { reportFailure(WorkspaceError.unavailable); return nil }
        let incoming = prepared ?? incomingChat
        let existing = openChats.first { $0.threadID == thread.id }
            ?? (incoming?.workspace === self && incoming?.threadID == thread.id ? incoming : nil)
        let directory = thread.worktreePath ?? project.workspaceRoot
        if let existing, existing.project.id == project.id, existing.cwd.utf8.elementsEqual(directory.utf8),
           existing.thread?.archivedAt == thread.archivedAt {
            showChat(existing, linked: linked)
            return existing
        }
        // A linked page can miss a checkout change while off screen. Replace it instead of keeping two owners.
        let target = makeChat(thread, in: project)
        showChat(target, linked: linked && existing == nil)
        return target
    }

    private func makeChat(_ thread: ThreadSummary, in project: Project) -> ChatController {
        let target = ChatController(workspace: self, project: project, thread: thread)
        if let index = recentText.firstIndex(where: { $0.id == thread.id }) {
            target.timeline.prepareReturn(recentText.remove(at: index).rows)
        }
        return target
    }

    func newThread(_ project: Project, text: String? = nil, linked: Bool = false) {
        cancelOpening()
        let next = openChats.first { $0.threadID == nil && $0.newDraftKey == nil && $0.project.id == project.id }
            ?? ChatController(workspace: self, project: project, thread: nil)
        showChat(next, linked: linked)
        if let text { next.insert(text) }
    }

    private func rememberTools(_ page: ChatController, detached: Bool = true) {
        guard let tools = page.threadTools else { return }
        tools.localPreview?.stop()
        if page === chat {
            page.rememberFocus()
            tools.returnToComposer = page.focusOnAppear
            tools.reopenOnReturn = inspector === tools || parkedTool === tools
            parkedTool = nil
        }
        let target = RecentChatID.Target(page)
        guard detached, !stopped, page.thread?.archivedAt == nil,
              tools.context == .init(target: target, directory: page.cwd) else { return }
        if case .draft(let id) = target, recentDraft(id) == nil { return }
        recentTools.removeAll { $0.tools.context?.target == target }
        recentTools.insert((page.project.id, tools), at: 0)
        if recentTools.count > 3 {
            let evicted = recentTools.removeLast()
            rememberFile(in: evicted.tools, project: evicted.project)
        }
        page.threadTools = nil
        page.git = nil
        // A first send can complete after navigation. Keep its weak source for promotion.
        if page.thread != nil { tools.source = nil }
    }

    // A read-only conversation belongs on the parent's Back stack, never beside it.
    func openLinkedAgent(_ child: LinkedAgentViewController, from parent: ChatController) {
        guard chat === parent, viewIfLoaded?.window != nil else { return }
        cancelOpening()
        pendingTool = nil
        saveReadingPosition()
        if inspector is ThreadTools { parkTool() }
        else { closeInspector() }
        detailNavigation.pushViewController(child, animated: UIView.areAnimationsEnabled)
    }

    func showChat(_ controller: ChatController, linked: Bool) {
        pendingTool = nil
        if !connected { wake() }
        if viewIfLoaded?.window != nil { controller.prepareThread() }
        saveReadingPosition()
        restoredSelection = true
        if controller === chat, let tools = controller.threadTools, inspector === tools {
            if !canShowInspector { columns?.showChat() }
            revealChat()
            return
        }
        let target = RecentChatID.Target(controller)
        let previous = recentTools.firstIndex { $0.tools.context?.target == target }
            .map { recentTools.remove(at: $0) }
        let file = controller.thread == nil ? recentFiles.removeValue(forKey: controller.draftID) : nil
        // UIKit can run viewDidAppear before the returning inspector is attached.
        if let previous { controller.focusOnAppear = previous.tools.returnToComposer }
        else if file != nil { controller.focusOnAppear = false }
        // Linked pages below the destination stay on UIKit's Back stack and keep their own tools.
        var removing = !linked
        for page in openChats {
            if page === controller { removing = true; continue }
            if RecentChatID.Target(page) == target { continue }
            rememberTools(page, detached: removing)
        }
        closeInspector(keepingBookmark: true)
        let visible = chat?.isChatVisible == true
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
        // showing() refreshes the project root. Check it before reattaching an editor or terminal.
        if controller.thread == nil, previous != nil || file != nil { controller.loadViewIfNeeded() }
        if let previous, chat === controller, controller.threadTools == nil,
           previous.tools.viewIfLoaded?.window == nil, controller.thread?.archivedAt == nil,
           previous.project == controller.project.id, controller.thread == nil || controller.thread?.projectId == previous.project,
           controller.project.raw["archivedAt"] == .null,
           previous.tools.context == .init(target: target, directory: controller.cwd) {
            previous.tools.source = controller
            controller.threadTools = previous.tools
            controller.git = previous.tools.git
            parkReturningTools(controller)
        } else if let file, chat === controller, controller.threadTools == nil,
                  controller.project.raw["archivedAt"] == .null, controller.project.id == file.project,
                  file.context == .init(target: target, directory: controller.cwd) {
            resumeEditor(path: file.path, from: controller)
        }
        if canShowInspector, !linked, let parkedTool, parkedTool.source === controller {
            presentInspector(parkedTool)
        } else if !linked, previous == nil, controller.threadTools == nil, controller === chat,
                  let id = controller.threadID,
                  let saved = toolBookmarks.first(where: { $0.threadID == id }) {
            pendingTool = saved
            restoreToolIfReady()
        }
    }

    private func parkReturningTools(_ controller: ChatController) {
        guard let tools = controller.threadTools, tools.reopenOnReturn else { return }
        tools.reopenOnReturn = false
        parkedTool = tools
        controller.viewIfLoaded?.setNeedsLayout()
    }

    // A collapsed split can reparent the chat while the detail stack is offscreen.
    func showing(_ controller: ChatController) {
        guard chat === controller, selectedChat !== controller else { return }
        controller.updateProject()
        controller.setConnectionMessage(connectionMessage)
        selectedChat = controller
        closeInspector(keepingBookmark: true)
        parkReturningTools(controller)
        recordSelection(controller.threadID)
    }

    func selectCreated(_ id: String, replacing draftID: String, from controller: ChatController) {
        guard !stopped else { return }
        sessions?.finishDraft(draftID, sentTo: id)
        if controller.threadTools == nil, let index = recentTools.firstIndex(where: { $0.tools.source === controller }) {
            controller.threadTools = recentTools.remove(at: index).tools
        }
        controller.threadTools?.promote(from: controller)
        if chat === controller {
            recordSelection(id)
            rememberTool()
        } else if !openChats.contains(controller) { rememberTools(controller) }
    }

    func finishBackgroundLaunch(_ created: ThreadSummary, send: OfflineSend) {
        sessions?.finishDraft(send.key, sentTo: created.id)
        let directory = created.worktreePath ?? send.directory
        for entry in recentTools where entry.project == created.projectId {
            entry.tools.promote(draftID: send.key, to: created, directory: directory)
        }
    }

    private func recordSelection(_ id: String?) {
        guard !stopped else { return }
        sidebar.select(threadID: id, draft: id == nil ? chat : nil)
        sessions?.recordSelection(in: self)
        sessions?.changed(self)
        if let id, let thread = chat?.thread, thread.id == id {
            HomeShortcuts.update(environment: environment, thread: thread)
        }
        if id == nil, let chat {
            // A project draft has no server thread yet. Keep its local key distinct from a thread ID.
            UserDefaults.standard.set(["draft": chat.draftID], forKey: selectionKey)
        } else {
            UserDefaults.standard.set(id, forKey: selectionKey)
        }
    }

    func rememberVisibleText(of chat: ChatController) {
        guard !stopped, let id = chat.threadID, chat.isViewLoaded else { return }
        let rows = chat.timeline.visibleText()
        guard !rows.isEmpty else { return }
        recentText.removeAll { $0.id == id }
        recentText.insert((id, rows), at: 0)
        if recentText.count > 4 { recentText.removeLast() }
    }

    func initialLayout(in timeline: TimelineViewController, thread id: String) -> TimelineViewController.Opening? {
        let pane = inboxDestination != nil ? sessions?.active?.viewIfLoaded : (isCollapsed ? viewIfLoaded : detailNavigation.viewIfLoaded)
        guard let pane, pane.bounds.width > 0, bookmarks[find: id] == nil else { return nil }
        var width = pane.bounds.width
        // Before the first layout, the detail stack still has UIKit's provisional width.
        // A saved tool puts the conversation on the leading side of the fold.
        if geometry == nil, !isCollapsed, viewIfLoaded?.window != nil {
            let (layout, hinge) = measureWorkspace()
            if hinge, layout.supportsInspectorColumn, toolBookmarks.contains(where: { $0.threadID == id }) {
                width = view.bounds.inset(by: view.safeAreaInsets).width - layout.inspector
            }
        }
        let metrics = TimelineMetrics(width: width, category: pane.traitCollection.preferredContentSizeCategory,
                                      previews: true, workspacePreviews: environment.permissions.contains("filesystem:read"),
                                      sizes: .forTimeline)
        return timeline.opening(at: bookmarks[id], metrics: metrics)
    }

    func restoreReadingPosition(of chat: ChatController) {
        guard let id = chat.threadID else { return }
        chat.timeline.restore(bookmarks[id], find: bookmarks[find: id])
    }

    func saveReadingPosition() {
        if viewIfLoaded?.window != nil { rememberTool() }
        if let chat { saveReadingPosition(of: chat) }
    }

    func saveReadingPosition(of chat: ChatController) {
        guard !stopped, let id = chat.threadID, chat.isViewLoaded else { return }
        bookmarks[find: id] = chat.timeline.findState
        if chat.detail != nil { bookmarks[id] = chat.timeline.bookmark }
    }

    func returnedToList(from controller: ChatController) {
        guard chat === controller, columns == nil, isCollapsed,
              primaryNavigation.topViewController === threadList, primaryNavigation.viewIfLoaded?.window != nil else { return }
        saveReadingPosition()
        rememberTools(controller)
        showPlaceholder()
        recordSelection(nil)
    }

    func revealChat() {
        show(.secondary)
        // The outgoing tool's overlay can still be visible while UIKit restores the tiled list.
        if !isCollapsed, geometry?.overlay == true || (displayMode == .oneOverSecondary && preferredSplitBehavior != .tile) ||
            (hasInspector && geometry?.roomForThree == false) { hide(.primary) }
    }

    func showTool(_ action: WorkspaceAction, from source: ChatController? = nil, replacing: Bool = false,
                  make: () -> UIViewController) {
        guard let source = source ?? chat, source === chat else { return }
        let nav = source.threadTools ?? waitingTools ?? ThreadTools(workspace: self)
        source.threadTools = nav
        nav.source = source
        nav.select(action, context: .init(target: .init(source), directory: source.cwd), replacing: replacing, make: make)
        pendingTool = nil
        presentInspector(nav)
    }

    func closeTool(from source: ChatController, completion: (() -> Void)? = nil) {
        if parkedTool?.source === source {
            parkedTool = nil
            if let id = source.threadID { saveTool(nil, for: id) }
        }
        if let tools = source.threadTools, inspector === tools { closeInspector(completion: completion) }
        else { completion?() }
    }

    func showReview(project: Project, issues: Bool = false) {
        if let lastReview, lastReview.project == project,
           let page = lastReview.column.viewControllers.first as? ReviewViewController,
           page.kind == (issues ? .issue : .pullRequest) {
            presentInspector(lastReview.column)
            return
        }
        let review = ReviewViewController(rpc: rpc, environment: environment, projectID: project.id, showIssues: issues)
        lastReview = (project, showInspector(review))
    }

    func showUsage(across workspaces: [WorkspaceController]? = nil, limits: Bool = false) {
        let hosts = (workspaces ?? [self]).filter { $0.environment.permissions.contains("diagnostics:read") }
        guard !hosts.isEmpty else { return }
        let machines = hosts.map { host in
            TokenUsageViewController.Machine(environment: host.environment,
                name: host.machineName, rpc: host.rpc,
                labels: Dictionary((host.catalog?.providers ?? []).map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first }),
                currentLimits: { [weak host] in
                    guard let host, host.catalogReady, let sessions = host.sessions,
                          sessions.machine(host.environment.id) === host, sessions.widgets?.enabled.contains(.usage) == true,
                          host.environment.permissions.isSuperset(of: ["orchestration:read", "diagnostics:read"]) else { return [] }
                    return host.configuration?.usage ?? []
                })
        }
        if let lastUsage, lastUsage.viewControllers.count == 1,
           let usage = lastUsage.topViewController as? TokenUsageViewController, usage.matches(machines) {
            if limits { usage.showAllLimits() }
            presentInspector(lastUsage)
            return
        }
        let usage = TokenUsageViewController(machines: machines)
        if limits { usage.showAllLimits() }
        lastUsage = showInspector(usage)
    }

    @discardableResult
    func showInspector(_ controller: UIViewController) -> WorkspaceColumn {
        let column = WorkspaceColumn(rootViewController: controller)
        let close = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self, weak column] _ in
            if column?.presentingViewController != nil { column?.dismiss(animated: true) }
            else { self?.closeInspector() }
        })
        controller.navigationItem.leftBarButtonItem = close
        presentInspector(column)
        return column
    }

    private func presentInspector(_ nav: WorkspaceColumn) {
        // Reattaching a cached stack during a machine switch can skip didShow.
        defer { if nav is ThreadTools { rememberTool() } }
        parkedTool = nil
        if inspector === nav {
            columns?.showTool()
            revealChat()
            return
        }
        closeInspector()
        // Keep the inbox visible when there is no conversation to put beside the tool.
        if chat == nil {
            placeSheet(nav, leading: false)
            present(nav, animated: true)
            return
        }
        let pages = secondaryNavigation.viewControllers
        let columns = ChatColumns(inspector: nav)
        self.columns = columns
        func attach() {
            updateSidebar()
            secondaryNavigation.setViewControllers([columns], animated: false)
            secondaryNavigation.setNavigationBarHidden(true, animated: false)
            columns.main.setViewControllers(pages, animated: false)
            displayColumns()
            revealChat()
        }
        // On a flat Duo the fold is inactive, but chat still has to change sides.
        // Sliding the sidebar out squeezes chat between it and the incoming tool.
        if hasHinge, canShowInspector, geometry?.roomForThree == false, displayMode == .oneBesideSecondary {
            UIView.performWithoutAnimation {
                attach()
                view.layoutIfNeeded()
            }
        } else { attach() }
    }

    private func sidebarOverride(in geometry: WorkspaceGeometry) -> DisplayMode? {
        if geometry.overlay { return !hasConversation && columns == nil ? .oneOverSecondary : .secondaryOnly }
        if inspector != nil && geometry.supportsInspectorColumn && !geometry.roomForThree { return .secondaryOnly }
        return geometry.pinsSidebar ? .oneBesideSecondary : nil
    }

    private func updateSidebar() {
        guard let geometry else { return }
        // Both the floating sidebar and a narrow two-column layout temporarily
        // override the user's choice. Keep it across transitions between them.
        let mode = sidebarOverride(in: geometry)
        let pin = mode == .oneBesideSecondary
        // When the list covers chat, align its trailing edge with the open tool.
        let overChat = hasInspector && hasHinge && geometry.supportsInspectorColumn && !geometry.roomForThree && !geometry.overlay
        let available = view.bounds.width - view.safeAreaInsets.left - view.safeAreaInsets.right
        let width = overChat ? available - geometry.inspector : geometry.sidebar
        let fixed = geometry.pinsSidebar || overChat
        let maximum = fixed ? width : max(380, width)
        if maximum > maximumPrimaryColumnWidth { maximumPrimaryColumnWidth = maximum }
        minimumPrimaryColumnWidth = fixed ? width : 280
        maximumPrimaryColumnWidth = maximum
        preferredPrimaryColumnWidth = width
        displayModeButtonVisibility = pin ? .never : .automatic
        presentsWithGesture = !pin
        if let mode {
            if savedSidebarMode == nil {
                savedSidebarMode = pin || geometry.overlay ? wideSidebarMode
                    : (!isCollapsed && displayMode == .secondaryOnly ? .secondaryOnly : .oneBesideSecondary)
            }
            preferredSplitBehavior = pin ? .tile : .overlay
            preferredDisplayMode = mode
        } else {
            preferredSplitBehavior = .tile
            if let savedSidebarMode {
                self.savedSidebarMode = nil
                preferredDisplayMode = savedSidebarMode
            }
        }
    }

    func closeInspector(keepingBookmark: Bool = false, completion: (() -> Void)? = nil) {
        guard let columns else { completion?(); return }
        let tools = columns.inspector as? ThreadTools
        tools?.localPreview?.stop()
        columns.detach()
        let pages = columns.main.viewControllers
        columns.main.setViewControllers([], animated: false)
        self.columns = nil
        // A disappearing editor flushes its draft and can save a final bookmark during detach.
        if !keepingBookmark, let tools, tools.selected == nil, let pendingTool {
            saveTool(nil, for: pendingTool.threadID)
            self.pendingTool = nil
        }
        if !keepingBookmark, case .thread(let id) = tools?.context?.target { saveTool(nil, for: id) }
        secondaryNavigation.setViewControllers(pages, animated: false)
        secondaryNavigation.setNavigationBarHidden(false, animated: false)
        updateSidebar()
        if chat == nil { show(.primary) }
        chat?.viewIfLoaded?.setNeedsLayout()
        completion?()
    }

    private func subscribe() {
        guard !stopped else { return }
        tasks.forEach { $0.cancel() }
        let canRead = environment.permissions.contains("orchestration:read")
        shellError = canRead ? nil : String(localized: "No permission to read threads")
        catalogError = nil
        // Let the host send the project list while UIKit lays out the saved chat.
        let shell = canRead ? Task.detached(priority: .userInitiated) { [data, includePreview = launchPreview == nil] in
            await data.shell(includePreview: includePreview)
        } : nil
        tasks = [
            Task { [weak self, rpc] in
                for await status in await rpc.statusUpdates() {
                    guard !Task.isCancelled, let self else { return }
                    disconnectReason = nil
                    switch status {
                    case .connected:
                        let current = await rpc.connection
                        guard !Task.isCancelled else { return }
                        environment = current?.environment ?? preferredEnvironment
                        socketID = current?.socketID
                        transportError = nil
                    case .connecting: socketID = nil; transportError = String(localized: "Connecting…")
                    case .disconnected(let message, let reason):
                        environment = preferredEnvironment
                        socketID = nil
                        disconnectReason = reason
                        lastReview = nil
                        lastUsage = nil
                        transportError = message
                    case .closed: return
                    }
                    updateStatus()
                    // The shell and the active thread can both arrive before this status.
                    if pendingTool != nil, shellReady { restoreToolIfReady() }
                }
            },
            Task { [weak self] in
                guard let shell else { return }
                do {
                    for try await value in await shell.value {
                        guard !Task.isCancelled, let self else { return }
                        if value.isCached && receivedShell { continue }
                        let statusChanged = snapshot.isCached != value.isCached || snapshot.synchronizedSocketID != value.synchronizedSocketID
                        let projectsChanged = snapshot.projects != value.projects
                        let historyChanged = projectsChanged || snapshot.searchRevision != value.searchRevision
                        receivedShell = true
                        snapshot = value
                        if let pendingPin, value.threads.contains(where: {
                            $0.id == pendingPin.id && $0.raw["pinOrderKey"].string == pendingPin.key
                        }) { self.pendingPin = nil }
                        linkReview?.update(projects: projects, threads: value.threads, catalog: catalog)
                        sidebar.display(value)
                        if statusChanged { updateStatus() }
                        else {
                            if historyChanged { refreshThreadHistory() }
                            chat?.threadTools?.refreshAgentActivity()
                            sessions?.changed(self)
                        }
                        if let target = pendingThread { openThread(target) }
                        if projectsChanged {
                            if let lastReview, project(lastReview.project.id) != lastReview.project { self.lastReview = nil }
                            recentTools.removeAll { self.project($0.project)?.raw["archivedAt"] != .null }
                            chat?.updateProject()
                        }
                        restoreIfNeeded()
                        openPendingProject()
                        sharedItems?.workspaceChanged()
                    }
                } catch {
                    guard !Task.isCancelled else { return }
                    self?.shellError = error.localizedDescription
                    self?.updateStatus()
                }
            }
        ]
        subscribeToConfiguration()
    }

    func subscribeToConfiguration() {
        guard !stopped, !tasks.isEmpty else { return }
        let usage = sessions?.widgets?.enabled.contains(.usage) == true &&
            environment.permissions.isSuperset(of: ["diagnostics:read", "orchestration:read"])
        configurationTask?.cancel()
        configurationTask = Task { [weak self, commands] in
            do {
                for try await update in commands.configurationUpdates(includeUsage: usage) {
                    guard !Task.isCancelled, let self else { return }
                    let value = update.catalog
                    let catalogChanged = value != catalog || catalogError != nil
                    catalogError = nil
                    let pressureChanged = configuration?.pressure != update.pressure
                    let usageChanged = configuration?.usage != update.usage
                    let defaultsChanged = configuration?.projectDefaults != update.projectDefaults ||
                        configuration?.subscription != update.subscription
                    configuration = update
                    if defaultsChanged { NotificationCenter.default.post(name: ProjectThreadDefaults.didChange, object: self) }
                    if catalogChanged { (inspector as? ThreadTools)?.localPreview?.refreshAccess() }
                    if usageChanged { sessions?.widgets?.changed() }
                    if pressureChanged || update.pressure != nil { updatePressure() }
                    guard catalogChanged else { continue }
                    deliverOfflineSends()
                    sidebar.scratchWorkspaceRoot = value.scratchWorkspaceRoot
                    sidebar.hiddenTags = value.hiddenThreadTags
                    sidebar.deliverTriage()
                    sidebar.tagSettingsUnavailable = false
                    if let target = pendingThread, target.fromWidget, shellReady, catalogReady { openThread(target) }
                    sessions?.changed(self)
                    restoreIfNeeded()
                    linkReview?.update(projects: projects, threads: snapshot.threads, catalog: value)
                    sharedItems?.workspaceChanged()
                    chat?.refreshComposer()
                    await data.updatePreviewCatalog(value)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.catalogError = error.localizedDescription
                self?.sidebar.tagSettingsUnavailable = true
                self?.restoreIfNeeded()
                self?.updateStatus()
            }
        }
    }

    // Keep a destination only. FileEdits owns the draft and selection. The host
    // must still have the same running terminal before it can show any output.
    private struct ToolBookmark: Codable {
        enum Page: Codable {
            case terminal(TerminalRestoration)
            case output(TimelineToolController.Bookmark)
            case source(directory: String, path: String, line: Int?, dirty: Bool, scroll: SourceScroll?)
            case diff(GitDiffBookmark)
            case files, changes
        }
        let threadID: String
        let checkout: JSON
        let page: Page
    }

    // Keep only the last tool per recent conversation, even when UIKit has dropped the stack.
    private var toolBookmarks: [ToolBookmark] {
        guard let data = savedToolPages.data else { return [] }
        let decoder = JSONDecoder()
        if let list = try? decoder.decode([ToolBookmark].self, from: data) { return list }
        return (try? decoder.decode(ToolBookmark.self, from: data)).map { [$0] } ?? []
    }

    private func saveTool(_ bookmark: ToolBookmark?, for id: String) {
        guard !stopped else { return }
        var list = toolBookmarks
        guard bookmark != nil || list.contains(where: { $0.threadID == id }) else { return }
        list.removeAll { $0.threadID == id }
        if let bookmark { list.insert(bookmark, at: 0) }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        if let data = try? encoder.encode(Array(list.prefix(8))) { savedToolPages.save(data) }
    }

    func rememberTool() {
        guard !stopped, canShowInspector || hasHinge, let tools = inspector as? ThreadTools,
              let chat = tools.activeSource, let thread = chat.thread, thread.archivedAt == nil,
              thread.id == savedThreadID, tools.context == .init(target: .thread(thread.id), directory: chat.cwd)
        else { return }
        let page: ToolBookmark.Page?
        switch tools.topViewController {
        case let terminal as TerminalViewController:
            page = terminal.restorableTerminal.map(ToolBookmark.Page.terminal)
        case let output as TimelineToolController:
            page = output.bookmark.map(ToolBookmark.Page.output)
        case let file as SourceFileViewController:
            page = file.restorationLocation.map {
                let location = file.readingLocation
                return .source(directory: $0.directory, path: $0.path, line: location.line,
                               dirty: file.hasFileDraft, scroll: location.scroll)
            }
        case let diff as GitDiffViewController: page = diff.restorationLocation.map(ToolBookmark.Page.diff)
        case let reader as GitTextReader: page = reader.restorationLocation.map(ToolBookmark.Page.diff)
        case is FilesViewController: page = .files
        case is GitViewController: page = .changes
        default: page = nil
        }
        let bookmark = page.map { ToolBookmark(threadID: thread.id, checkout: thread.queueCheckout(in: chat.cwd), page: $0) }
        saveTool(bookmark, for: thread.id)
    }

    func restoreToolIfReady(taskFolder: JSON? = nil, diffFile: GitReviewFile? = nil) {
        guard let saved = pendingTool, let chat, let thread = chat.thread, let subscription = chat.activeSubscription,
              canShowInspector, viewIfLoaded?.window != nil, repositoryLookup == nil else { return }
        guard !hasInspector || waitingTools != nil, chat.threadTools == nil, saved.threadID == thread.id,
              savedThreadID == thread.id, thread.archivedAt == nil, thread.projectId == chat.project.id,
              changingWorkspace != thread.id, chat.project.raw["archivedAt"] == .null,
              saved.checkout == thread.queueCheckout(in: chat.cwd),
              saved.checkout["directory"].string?.utf8.elementsEqual(chat.cwd.utf8) == true,
              presentedViewController == nil else { pendingTool = nil; return }
        let actions = availableActions(for: chat)
        let cwd = chat.cwd
        let inWorktree = !cwd.utf8.elementsEqual(chat.project.workspaceRoot.utf8)
        // Both a diff and its source file can belong to a sibling worktree.
        let directory: String
        switch saved.page {
        case .source(let folder, _, _, _, _): directory = folder
        case .diff(let diff): directory = diff.directory
        default: directory = cwd
        }
        var sibling: GitRepository?
        if !directory.utf8.elementsEqual(cwd.utf8) {
            guard actions.contains(.files) else { pendingTool = nil; return }
            if inWorktree, taskFolder == nil {
                repositoryLookup = Task { [weak self, rpc] in
                    let response = try? await rpc.call("workspace.taskFolder", ["worktreePath": .string(cwd)],
                                                       whileActive: subscription)
                    guard let self, !Task.isCancelled else { return }
                    repositoryLookup = nil
                    guard self.chat?.activeSubscription == subscription else { restoreToolIfReady(); return }
                    restoreToolIfReady(taskFolder: response?["taskFolder"] ?? .null)
                }
                return
            }
            if inWorktree {
                guard let taskFolder, taskFolder["projectId"].string == chat.project.id,
                      taskFolder["projectPath"].string?.utf8.elementsEqual(cwd.utf8) == true else { pendingTool = nil; return }
            }
            let repositories = GitRepository.tracked(chat.project.raw["trackedFolders"].array ?? [],
                                                     inWorktree: inWorktree, taskFolder: taskFolder ?? .null)
            let matches = repositories.filter { $0.path.utf8.elementsEqual(directory.utf8) }
            guard matches.count == 1 else { pendingTool = nil; return }
            sibling = matches.first
        }
        if case .diff(let diff) = saved.page, diffFile == nil, actions.contains(.changes), actions.contains(.files) {
            repositoryLookup = Task { [weak self, rpc] in
                let file = try? await GitReviewViewController.restoredFile(diff) { method, input in
                    try await rpc.call(method, input, whileActive: subscription)
                }
                guard let self, !Task.isCancelled else { return }
                repositoryLookup = nil
                guard self.chat?.activeSubscription == subscription else { restoreToolIfReady(); return }
                guard let file else { pendingTool = nil; return }
                restoreToolIfReady(taskFolder: taskFolder, diffFile: file)
            }
            return
        }
        defer { if pendingTool != nil { pendingTool = nil } }
        switch saved.page {
        case .output(let output) where environment.permissions.contains("orchestration:read"):
            guard let item = chat.detail?.items.first(where: output.matches) else { return }
            chat.openOutput(item, restoring: output)
        case .terminal(let terminal) where actions.contains(.terminal) && environment.permissions.contains("terminal:read"):
            chat.terminal(restoring: terminal)
        case .source(let directory, let path, let line, let dirty, let scroll) where actions.contains(.files):
            let edit = dirty && environment.permissions.contains("filesystem:write")
            if edit, directory.utf8.elementsEqual(cwd.utf8) {
                resumeEditor(path: path, from: chat)
                return
            }
            showTool(.files, from: chat, replacing: true) {
                let browser = FilesViewController(rpc: rpc, environment: environment, cwd: cwd)
                browser.prepareSource(in: directory, path: path, line: line, edit: edit, scroll: scroll)
                return browser
            }
        case .diff(let diff) where actions.contains(.changes) && actions.contains(.files):
            guard let diffFile else { return }
            chat.changes()
            chat.git?.restoreDiff(diff, file: diffFile, sibling: sibling)
        case .files: runTool(.files, from: chat)
        case .changes: runTool(.changes, from: chat)
        default: break
        }
    }

    private func restoreIfNeeded() {
        if pendingTool != nil { restoreToolIfReady() }
        guard !stopped, viewIfLoaded?.window != nil, !restoredSelection, receivedShell else { return }
        if let id = UserDefaults.standard.dictionary(forKey: selectionKey)?["draft"] as? String {
            if case .project = draftRoute(id) {
                restoredSelection = true
                openDraft(id)
            } else if !snapshot.isCached { restoredSelection = true }
            return
        }
        guard sidebar.hasTagSettings || catalogError != nil else { return }
        guard let id = savedThreadID else { restoredSelection = true; return }
        if snapshot.isCached && !sidebar.canOpenCachedThread(id, in: snapshot) { return }
        if let row = snapshot.threads.first(where: { $0.id == id }) {
            if !sidebar.visibleThreads([row]).isEmpty { open(row) }
            if !snapshot.isCached { restoredSelection = true }
            return
        }
        // A linked child or an older settled thread can be missing from the shell.
        // Let explicit navigation win if it arrives during the lookup.
        guard !snapshot.isCached, opening == nil else { return }
        opening = Task { [weak self, data] in
            let row = try? await data.lookupThread(id)
            guard let self, !Task.isCancelled else { return }
            opening = nil
            guard !restoredSelection, viewIfLoaded?.window != nil else { return }
            restoredSelection = true
            guard !hasInspector, presentedViewController == nil, savedThreadID == id,
                  let row, row.archivedAt == nil, project(row.projectId) != nil,
                  !sidebar.visibleThreads([row]).isEmpty else { return }
            open(row)
        }
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        sessions?.firstComposer = nil
        lastReview = nil
        lastUsage = nil
        recentText.removeAll()
        for item in recentTools { rememberFile(in: item.tools, project: item.project) }
        recentTools.removeAll()
        parkedTool = nil
        for page in openChats where page.threadTools !== inspector && page.threadTools?.viewIfLoaded?.window == nil {
            if let tools = page.threadTools { rememberFile(in: tools, project: page.project.id) }
            page.threadTools = nil
            page.git = nil
            page.viewIfLoaded?.setNeedsLayout()
        }
        Task { [data] in await data.releaseRecentThreads() }
    }

    private func updatePressure() {
        sidebar.updatePressure()
        sessions?.active?.inbox?.updatePressure()
    }

    private func updateStatus() {
        if disconnectReason != nil || shellError != nil { dismissWaitingTools() }
        if requiresSignIn { ReadAloud.stop(in: environment.id) }
        let wasWritable = sidebar.canWrite
        sidebar.setOnline(shellReady)
        refreshThreadHistory()
        updatePressure()
        chat?.threadTools?.refreshLocation()
        chat?.threadTools?.refreshAgentActivity()
        updateWorkspaceButtons()
        for page in openChats { page.threadTools?.updateButtons() }
        sidebar.statusMessage = transportError ?? shellError ?? catalogError ?? sidebar.draftError ?? cachedMessage
        sessions?.changed(self, status: true)
        chat?.setConnectionMessage(connectionMessage)
        if let target = pendingThread, target.fromWidget, shellReady, catalogReady { openThread(target) }
        if !wasWritable && canOperate { chat?.markVisited() }
        if canOperate {
            sidebar.deliverTriage()
            deliverOfflineSends()
        } else { stopOfflineSends() }
        if pendingCompose { follow(.compose) }
    }

    private var cachedMessage: String? {
        if snapshot.isCached { return String(localized: "Showing saved threads") }
        return connected && !shellReady ? String(localized: "Loading threads…") : nil
    }
    var connectionMessage: String? { transportError ?? shellError ?? catalogError ?? cachedMessage }
    var showingCache: Bool { snapshot.isCached }

    var recoveryRoutes: UIAction? {
        guard !stopped, !connected, let onRoutes else { return nil }
        return UIAction(title: String(localized: "Routes"), subtitle: environment.address, image: UIImage(systemName: "network")) { _ in
            onRoutes()
        }
    }

    func retry() {
        if requiresSignIn { onReconnect?(); return }
        if sidebar.draftError != nil {
            sidebar.loadDrafts()
            updateConnectionActivity()
            updateStatus()
        }
        wake()
        if shellError != nil || catalogError != nil { subscribe(); updateStatus() }
        chat?.retryIfNeeded()
    }

    private var foreground = false
    private var retryPriority = RPCClient.RetryPriority.idle
    private var reportedActive = false

    func setForeground(_ foreground: Bool) {
        self.foreground = foreground
        updateConnectionActivity()
    }

    func updateConnectionActivity() {
        let active = sessions?.sceneActive == true
        let queued = active && sidebar.hasPendingDelivery
        let priority: RPCClient.RetryPriority = queued ? .queued : foreground ? .visible : .idle
        guard retryPriority != priority || reportedActive != active else { return }
        retryPriority = priority
        reportedActive = active
        Task { [rpc] in await rpc.updateActivity(priority, sceneActive: active) }
    }

    func wake() { Task { [rpc] in await rpc.wake() } }

    func stop() {
        guard !stopped else { return }
        stopped = true
        launchPreview?.cancel()
        launchPreview = nil
        pendingTool = nil
        for tools in retainedTools { tools.localPreview?.stop() }
        ReadAloud.stop(in: environment.id)
        stopOfflineSends()
        lastReview = nil
        lastUsage = nil
        recentText.removeAll()
        recentTools.removeAll()
        recentFiles.removeAll()
        sidebar.stop()
        if let child = presentedViewController as? WorkspaceController, child.sessions == nil { child.stop() }
        cancelOpening()
        tasks.forEach { $0.cancel() }
        configurationTask?.cancel()
        for page in openChats { page.stop() }
        Task { [rpc] in await rpc.close() }
    }

    func skipRestoration() {
        pendingTool = nil
        restoredSelection = true
    }

    override var keyCommands: [UIKeyCommand]? {
        guard presentedViewController == nil else { return nil }
        var keys = [UIKeyCommand(title: String(localized: "Command palette"), action: #selector(shortcutPalette),
                                 input: "k", modifierFlags: .command)]
        if let previousThreadKey { keys.append(previousThreadKey) }
        if parentMachine != nil {
            keys.append(UIKeyCommand(title: String(localized: "Close"), action: #selector(closeVisit),
                                     input: "w", modifierFlags: .command))
        }
        for action in availableActions {
            guard let (key, modifiers) = action.shortcut, !(action == .search && chat?.threadID != nil) else { continue }
            keys.append(UIKeyCommand(title: action.label.title, action: #selector(runCommand(_:)), input: key,
                                     modifierFlags: modifiers, propertyList: action.rawValue))
        }
        for number in 1...9 {
            keys.append(UIKeyCommand(title: String(localized: "Go to thread \(number)"), action: #selector(jump(_:)),
                                     input: String(number), modifierFlags: .command))
        }
        return keys
    }

    @objc private func shortcutPalette() { showPalette() }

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
