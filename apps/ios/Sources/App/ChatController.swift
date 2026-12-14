import Accessibility
import UIKit

extension ThreadDetail {
    func activityAnnouncement(after old: ThreadDetail?) -> String? {
        guard let old, !isCached, !old.isCached, !thread.isProviderAgent,
              subscription != nil, subscription == old.subscription, timelineSnapshot == old.timelineSnapshot,
              thread.id == old.thread.id, thread.activeRunId != old.thread.activeRunId else { return nil }
        if thread.activeRunId != nil { return String(localized: "Working") }
        // A newer queued message may already have been cancelled. Speak the outcome
        // of the run the person was following.
        guard let run = old.thread.activeRunId else { return nil }
        switch rewindRuns[run]?["status"].string {
        case "completed": return String(localized: "Done")
        case "failed": return String(localized: "Failed")
        case "interrupted", "cancelled": return String(localized: "Stopped")
        default: return nil
        }
    }
}

struct StreamingHaptics {
    private var lastTick: TimeInterval = 0

    mutating func tick(from old: ThreadDetail?, to next: ThreadDetail, at now: TimeInterval) -> Bool {
        // Opening a conversation or receiving a fresh snapshot after reconnect is silent.
        guard let old, old.timelineSnapshot == next.timelineSnapshot, old.subscription == next.subscription,
              !old.isCached, !next.isCached, next.thread.isRunning,
              let reply = next.items.last(where: { $0.kind == .assistant && $0.isStreaming }) else { return false }
        if let previous = old.items.last(where: { $0.kind == .assistant && $0.isStreaming }), previous.id == reply.id {
            guard previous !== reply, now >= lastTick + 0.32, reply.text.utf16.count > previous.text.utf16.count else { return false }
        }
        lastTick = now
        return true
    }
}

final class ChatController: UIViewController {
    weak var workspace: WorkspaceController?
    private(set) var project: Project
    let environment: SavedEnvironment
    var machineName: String { workspace?.machineName ?? environment.name }
    let commands: ChatCommands
    let rpc: RPCClient
    let data: WorkspaceData
    private(set) var thread: ThreadSummary?
    var reviewOrigin: ReviewItem?
    var mergingBack = false
    var resumingRunID: String?
    var threadID: String? { thread?.id }
    var cwd: String {
        if let thread {
            // A scratch chat can move before the new project reaches the inbox.
            if thread.projectId != project.id, let directory = composer.cwd { return directory }
            return thread.worktreePath ?? project.workspaceRoot
        }
        return composer.selectedWorkspace?["worktreePath"].string ?? project.workspaceRoot
    }
    var canWrite: Bool { workspace?.canWrite == true }
    private(set) var detail: ThreadDetail?
    let timeline = TimelineViewController()
    let composer: ComposerViewController
    let prompts = PromptBar()
    let agents = AgentBar()
    var canCompose: Bool { canDirectTurn && !composer.draftUnavailable }
    var canDirectTurn: Bool {
        guard canWrite, thread?.isProviderAgent != true else { return false }
        let state = thread?.raw["handoff"]["state"].string
        return state != "departing" && state != "departed"
    }
    var activeSubscription: RPCSubscription? {
        guard let workspace, workspace.shellReady, thread?.projectId == project.id, let source = detail?.subscription,
              source.socketID == workspace.socketID else { return nil }
        return source
    }
    var liveCommands: ChatCommands? {
        guard canWrite, let activeSubscription else { return nil }
        return ChatCommands(rpc: rpc, subscription: activeSubscription)
    }
    private var sendWarning: OutputActions?

    func queueCheckout() throws -> JSON {
        // The thread can sync before this socket has advertised checkout checks.
        guard let thread, let workspace, workspace.catalogReady, let catalog = workspace.catalog else {
            throw RPCSubscription.changed
        }
        guard catalog.supportsDirectCheckout else {
            throw ComposerProblem("Update T3 Code on \(visibleApprovalText(machineName)) to send safely.")
        }
        return thread.queueCheckout(in: cwd)
    }

    private func replyCheckout(for submission: DraftSubmission) throws -> MessageCheckout? {
        if case .steer(let run) = submission.delivery,
           thread?.activeRunId != run || workspace?.catalog?.supportsTargetedSteer != true {
            throw ComposerProblem("The turn changed. Check your follow-up before sending.")
        }
        guard let thread else { return nil }
        if let workspace, workspace.catalogReady, let catalog = workspace.catalog, !catalog.supportsDirectCheckout,
           submission.delivery == .start, !submission.message.freshContext, !thread.isRunning,
           thread.matchesModes(submission.selection), detail?.offlineRepliesPaused == false,
           detail?.queuedRuns.isEmpty == true, composer.pendingSend == nil {
            return .legacy(catalog.supportsQueueCheckout ? thread.queueCheckout(in: cwd) : nil)
        }
        return .guarded(try queueCheckout())
    }

    private func confirmLegacySend() async throws {
        let warning = OutputActions(self)
        sendWarning = warning
        defer { sendWarning = nil }
        do {
            try await warning.confirm(
                String(localized: "Send without checkout protection?"),
                detail: String(localized: "Update T3 Code on \(visibleApprovalText(machineName)) to check the folder and branch. This message could run in a different checkout."),
                action: String(localized: "Send Once"))
        } catch is CancellationError {
            throw ComposerProblem("Not sent · Review message")
        }
    }

    private var canOperate: Bool {
        guard let workspace, workspace.canOperate else { return false }
        if let thread { return activeSubscription != nil && workspace.changingWorkspace != thread.id }
        return workspace.project(project.id)?.raw["archivedAt"] == .null
    }
    var canStopTurn: Bool {
        canDirectTurn && canOperate && thread?.archivedAt == nil && thread?.activeRunId != nil && detail?.isCached == false
    }
    var canManageGoal: Bool { canOperate && canCompose && streamError == nil && connectionMessage == nil }
    private lazy var goal = ThreadGoalBar(chat: self)
    private lazy var fileRecovery = FileRecoveryButton(chat: self)
    private lazy var workspaceRecovery = WorkspaceRecoveryButton(chat: self)
    private lazy var worktreeSetup = WorktreeSetupButton(chat: self)
    var workspaceMissing: Bool { !workspaceRecovery.isHidden }
    func checkWorkspaceAgain() { workspaceRecovery.update(force: true) }
    private let guest = GuestStatusButton()
    private lazy var rewind = ThreadRewind(commands: commands, data: data, composer: composer)
    private let banner = UIButton(type: .system)
    private let stopNotice = UIButton(type: .system)
    private let queue = UIButton(type: .system)
    private let start = UIButton(type: .system)
    private let copyProject = UIButton(type: .system)
    private lazy var draftActions = UIStackView(arrangedSubviews: [start, copyProject])
    private let empty = UILabel()
    private lazy var heading: UIButton = {
        let button = UIButton(type: .system)
        button.showsLargeContentViewer = true
        button.addInteraction(UILargeContentViewerInteraction())
        button.addAction(UIAction { [weak self] _ in self?.timeline.showMessageIndex() }, for: .touchUpInside)
        return button
    }()
    weak var git: GitViewController?
    var threadTools: ThreadTools?
    weak var settings: ThreadSettingsViewController?
    private var pendingSearch: (query: String, messageID: String?)?
    private var pendingCitation: String?
    var selectedWorkspace: JSON? {
        get {
            loadViewIfNeeded()
            return composer.selectedWorkspace
        }
        set {
            loadViewIfNeeded()
            composer.selectedWorkspace = newValue
            updateDirectory()
            updateWorkspaceTitle()
            composer.destination = checkoutLabel
        }
    }

    private func updateDirectory() {
        let directory = cwd
        if let previous = composer.cwd, !previous.utf8.elementsEqual(directory.utf8) {
            workspace?.closeTool(from: self)
            threadTools = nil
            git = nil
        }
        composer.cwd = directory
        timeline.cwd = directory
    }

    private var opening: Task<AsyncThrowingStream<ThreadDetail, Error>, Never>?
    private var subscription: Task<Void, Never>?
    private var previewDelay: Task<Void, Never>?
    private var syncingOnOpen: Bool { subscription == nil || previewDelay != nil }
    private var preview: ThreadDetail?
    private var history: Task<Void, Never>?
    private var loadingHistory: TimelineRequest?
    private var streamError: String?
    private var hasAppeared = false
    private var streamingHaptics = StreamingHaptics()
    private var coveredByTool: Bool {
        navigationController?.parent is ChatColumns && navigationController?.viewIfLoaded?.isHidden == true
    }
    private var previewingChat: Bool { (navigationController?.parent as? ChatColumns)?.isPreviewingChat == true }
    var isChatVisible: Bool { !coveredByTool && viewIfLoaded?.window != nil }
    private var canGiveFeedback: Bool {
        hasAppeared && !pendingTimeline && isChatVisible && !previewingChat && workspace?.chat === self &&
            workspace?.sidebarCoversChat == false && presentedViewController == nil && workspace?.presentedViewController == nil &&
            view.window?.windowScene?.activationState == .foregroundActive && activeSubscription != nil
    }

    func announceActivity(_ message: @autoclosure () -> String?) {
        guard UIAccessibility.isVoiceOverRunning, canGiveFeedback, thread?.isProviderAgent != true, let message = message() else { return }
        var text = AttributedString(message)
        text.accessibilitySpeechAnnouncementPriority = .low
        AccessibilityNotification.Announcement(text).post()
    }

    private var pendingVisit = false
    private var pendingTimeline = false
    private var readingOutput = false
    private(set) var connectionMessage: String?
    var focusOnAppear: Bool
    private lazy var showList = UIBarButtonItem(primaryAction: UIAction(
        title: String(localized: "Threads"), image: UIImage(systemName: "sidebar.left")
    ) { [weak self] _ in self?.workspace?.showThreadList() })
    private lazy var previousThread = UIBarButtonItem(primaryAction: UIAction(
        title: String(localized: "Previous thread"), image: UIImage(systemName: "clock.arrow.circlepath")
    ) { [weak self] _ in
        guard let self, workspace?.chat === self else { return }
        workspace?.previousThread()
    })
    private var bottomClearance: NSLayoutConstraint!
    private var finding = false
    private var warning: HostPressure.Kind?
    private lazy var controls = ComposerStack(rows: [banner, stopNotice, worktreeSetup, guest, agents, queue, goal, draftActions, workspaceRecovery],
                                              content: [fileRecovery, composer.view])
    private var controlsCenter: NSLayoutConstraint!
    private var controlsWidth: NSLayoutConstraint!
    private var preferredWidth: NSLayoutConstraint!
    var visitReturnButton: UIBarButtonItem? { didSet { viewIfLoaded?.setNeedsLayout() } }
    private lazy var actionButton = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] done in
            guard let self else { done([]); return }
            done(actions())
        }
    ]))
    private lazy var filesButton = UIBarButtonItem(image: UIImage(named: "t3-files"), primaryAction: UIAction { [weak self] _ in
        guard let self else { return }
        if threadTools?.activeTool != nil { workspace?.closeTool(from: self) }
        else { files() }
    })
    private lazy var resumeButton = UIBarButtonItem(primaryAction: UIAction { [weak self] _ in
        self?.workspace?.resumeTool()
    })

    init(workspace: WorkspaceController, project: Project, thread: ThreadSummary?) {
        self.workspace = workspace
        composer = workspace.sessions?.firstComposer ?? ComposerViewController()
        workspace.sessions?.firstComposer = nil
        visitReturnButton = workspace.visitCloseButton()
        self.project = project
        self.thread = thread
        environment = workspace.environment
        commands = workspace.commands
        rpc = workspace.rpc
        data = workspace.data
        focusOnAppear = thread == nil
        super.init(nibName: nil, bundle: nil)
        navigationItem.largeTitleDisplayMode = .never
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            // Keep the destination visible when scrolling before a send.
            navigationItem.navigationBarMinimization.minimizationBehavior = .never
        }
        #endif
        navigationItem.backButtonDisplayMode = .minimal
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { subscription?.cancel(); history?.cancel() }

    // UIKit can leave transcript links reachable under a menu from the navigation bar.
    private final class ChatView: UIView {
        override var accessibilityElementsHidden: Bool {
            get {
                if super.accessibilityElementsHidden { return true }
                return (next as? ChatController)?.barMenus.contains { $0.menuAppearance != .unknown } == true
            }
            set { super.accessibilityElementsHidden = newValue }
        }
    }

    override func loadView() { view = ChatView() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateHeading() }
        registerForTraitChanges([UITraitHorizontalSizeClass.self]) { (self: Self, _) in
            if self.pendingTimeline && self.readingOutput { self.displayTimeline() }
        }
        actionButton.title = String(localized: "Thread actions")
        actionButton.accessibilityLabel = actionButton.title
        actionButton.accessibilityIdentifier = "thread.actions"
        showList.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.workspace?.recentThreadsMenu()?.children ?? [])
        }])
        previousThread.accessibilityIdentifier = "thread.previous"
        previousThread.accessibilityLabel = String(localized: "Previous thread")
        previousThread.menu = showList.menu
        filesButton.accessibilityLabel = String(localized: "Files")
        filesButton.accessibilityIdentifier = "thread.files"
        filesButton.accessibilityHint = String(localized: "Touch and hold for tools and file links in view.")
        resumeButton.accessibilityIdentifier = "thread.resumeTool"
        resumeButton.accessibilityHint = filesButton.accessibilityHint
        filesButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            guard let self else { done([]); return }
            var items = [ThreadTools.menu(for: self)]
            if let files = replyFilesMenu() { items.append(files) }
            done(ReadAloud.controls(before: items))
        }])
        resumeButton.menu = filesButton.menu
        addChild(timeline)
        addChild(composer)
        view.addSubview(timeline.view)
        timeline.view.translatesAutoresizingMaskIntoConstraints = false
        timeline.didMove(toParent: self)
        setContentScrollView(timeline.scrollView, for: .top)
        empty.font = .preferredFont(forTextStyle: .title3)
        empty.adjustsFontForContentSizeCategory = true
        empty.textAlignment = .center
        empty.numberOfLines = 2
        empty.textColor = .secondaryLabel
        empty.isUserInteractionEnabled = false
        empty.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(empty)

        banner.isHidden = true
        banner.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            guard needsDraftRetry else { workspace?.retry(); return }
            loadComposer()
            if workspace?.sidebar.draftError != nil { workspace?.retry() }
            updateBanner()
            refreshComposer()
        }, for: .touchUpInside)
        stopNotice.isHidden = true
        stopNotice.addAction(UIAction { [weak self] _ in
            guard let self, let workspace, let thread, let forceStop else { return }
            forceStop.confirm(on: workspace, from: self, name: thread.title) { [weak self] in self?.forceStop }
        }, for: .touchUpInside)
        queue.isHidden = true
        queue.showsMenuAsPrimaryAction = true
        worktreeSetup.onShow = { [weak self] in self?.controls.includeVisibleRows() }
        for button in [banner, stopNotice, worktreeSetup, queue, start, copyProject, workspaceRecovery] {
            let height = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
            height.priority = .init(999)
            height.isActive = true
        }
        start.addAction(UIAction { [weak self] _ in self?.chooseWorkspace() }, for: .touchUpInside)
        draftActions.distribution = .fillEqually
        draftActions.isHidden = true
        copyProject.addAction(UIAction { [weak self] _ in
            guard let self, thread == nil, isChatVisible, let workspace, workspace.chat === self,
                  workspace.sidebar.canDraft, !workspace.requiresSignIn else { return }
            view.endEditing(true)
            do {
                try composer.validateRestore([])
                workspace.copyDraftToProject(draftID)
            } catch { reportFailure(error) }
        }, for: .touchUpInside)
        guest.addAction(UIAction { [weak self] _ in self?.shareThread() }, for: .touchUpInside)
        start.isHidden = true
        controls.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(controls)
        prompts.host = self
        prompts.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(prompts)
        composer.didMove(toParent: self)
        let safe = view.safeAreaLayoutGuide
        controlsCenter = controls.centerXAnchor.constraint(equalTo: safe.centerXAnchor)
        controlsWidth = controls.widthAnchor.constraint(lessThanOrEqualTo: safe.widthAnchor)
        preferredWidth = controls.widthAnchor.constraint(equalTo: safe.widthAnchor)
        // The expanded model button hugs its title at 750. Keep the draft as wide as the pane.
        preferredWidth.priority = .init(751)
        let keyboardBottom = controls.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        keyboardBottom.priority = .init(999)
        let restingBottom = controls.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        restingBottom.priority = .init(998)
        bottomClearance = controls.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor)
        // A request can arrive while Find has replaced the composer.
        let chatBottom = prompts.bottomAnchor.constraint(equalTo: controls.topAnchor)
        let findBottom = prompts.bottomAnchor.constraint(equalTo: controls.bottomAnchor)
        timeline.onFindVisibility = { [weak self] searching in
            self?.finding = searching
            self?.controls.isHidden = searching
            self?.updateHeading()
            (searching ? chatBottom : findBottom).isActive = false
            (searching ? findBottom : chatBottom).isActive = true
        }
        NSLayoutConstraint.activate([
            timeline.view.topAnchor.constraint(equalTo: safe.topAnchor),
            timeline.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            timeline.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            timeline.view.bottomAnchor.constraint(equalTo: prompts.topAnchor),
            prompts.leadingAnchor.constraint(equalTo: controls.leadingAnchor),
            prompts.trailingAnchor.constraint(equalTo: controls.trailingAnchor),
            chatBottom,
            empty.centerYAnchor.constraint(equalTo: timeline.view.safeAreaLayoutGuide.centerYAnchor),
            empty.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 20),
            empty.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -20),
            controlsCenter, controlsWidth, preferredWidth,
            controls.widthAnchor.constraint(lessThanOrEqualToConstant: 960),
            keyboardBottom, restingBottom, bottomClearance
        ])
        updateBarButtons()
        loadComposer()
        wireActions()
        workspace?.restoreReadingPosition(of: self)
        updateHeading()
        setConnectionMessage(workspace?.connectionMessage)
    }

    private func loadComposer() {
        composer.configure(draftID: draftID, rpc: rpc)
        composer.view.isHidden = !canCompose
        if threadID == nil { reviewOrigin = composer.reviewOrigin }
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        if !draftActions.isHidden {
            let vertical = traitCollection.preferredContentSizeCategory.isAccessibilityCategory || view.bounds.width < 340
            let axis: NSLayoutConstraint.Axis = vertical ? .vertical : .horizontal
            if draftActions.axis != axis { draftActions.axis = axis }
        }
        if usesTitleButton != (navigationItem.titleView != nil) { updateHeading() }
        updateBarButtons()
    }

    func focusComposerIfVisible() {
        if isChatVisible, canCompose, !finding, composer.viewIfLoaded?.window != nil { composer.focus() }
    }

    func rememberFocus() {
        focusOnAppear = composer.hasFocus
        (threadTools?.topViewController as? SourceFileViewController)?.rememberEditorFocus()
    }

    var showsFilesButton: Bool {
        workspace?.hiddenTool == nil && view.bounds.width >= 370 && environment.permissions.contains("filesystem:read") &&
            workspace?.connected == true && !showingCache
    }

    private func updateBarButtons() {
        guard !coveredByTool else { return }
        if workspace?.hasHinge == true, showList.customView == nil {
            for item in [showList, previousThread, actionButton, filesButton, resumeButton] { item.installDuoButton() }
        }
        // The cover's clock shares this bar. Two trailing buttons displace
        // both the thread title and the machine name.
        let cover = workspace?.hasHinge == true && (view.window?.bounds.width ?? view.bounds.width) < 600
        // The window can reach the cover before the columns decide which pane stays visible.
        if cover && (navigationController?.parent as? ChatColumns)?.isSideBySide == true { return }
        if cover != (navigationItem.titleMenuProvider != nil) {
            if cover {
                navigationItem.titleMenuProvider = { [weak self] _ in
                    guard let self else { return nil }
                    return UIMenu(title: navigationItem.title ?? "", children: actions())
                }
            } else { navigationItem.titleMenuProvider = nil }
            updateHeading()
        }
        var trailing = cover ? [] : [actionButton]
        if let tool = workspace?.hiddenTool {
            if resumeButton.accessibilityLabel != tool.label.title {
                resumeButton.image = .workspaceIcon(tool.label.symbol)
                resumeButton.accessibilityLabel = tool.label.title
                resumeButton.updateChatButton()
            }
            trailing.append(resumeButton)
        } else if showsFilesButton || threadTools?.activeTool != nil { trailing.append(filesButton) }
        if navigationItem.rightBarButtonItems != trailing { navigationItem.rightBarButtonItems = trailing }
        let active = threadTools?.activeTool
        let tool = active ?? .files
        let open = active != nil
        let label = open ? String(localized: "Hide") + ", " + tool.label.title : tool.label.title
        if filesButton.accessibilityLabel != label || filesButton.isSelected != open {
            filesButton.image = .workspaceIcon(tool.label.symbol)
            filesButton.accessibilityLabel = label
            filesButton.isSelected = open
            filesButton.updateChatButton()
        }
        let closeVisit = workspace?.isMainRoot(self) == true ? visitReturnButton : nil
        var leading = [closeVisit ?? (workspace?.hasInspector == true ? showList : nil)].compactMap { $0 }
        // On the cover, Recents lives in the title menu.
        if !cover, workspace?.hasThreadHistory == true { leading.append(previousThread) }
        if (navigationItem.leftBarButtonItems ?? []) != leading {
            navigationItem.leftItemsSupplementBackButton = closeVisit == nil
            navigationItem.leftBarButtonItems = leading
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard isChatVisible else { return }
        workspace?.updateListInset()
        #if canImport(UIKit, _version: 9127.0.85)
        guard #available(iOS 27.1, *) else { return }
        // Use the measured stack and keyboard guide. Reading the current stack
        // origin here would undo a correction on the very next layout pass.
        var safe = view.safeAreaInsets
        safe.bottom = max(safe.bottom, view.edgeInsets(for: .bar(onEdge: UIRectEdge.bottom, extent: 48)).bottom)
        let keyboard = view.keyboardLayoutGuide.layoutFrame
        composer.shortViewport = keyboard.height > safe.bottom && keyboard.minY < 520
        let divisions = view.reservedRegions(kind: .division).map { $0.frame }
        let occlusions = view.reservedRegions(kind: .occlusion).map { $0.frame }
        let height = prompts.bounds.height + (finding ? 0 : controls.bounds.height)
        let keyboardTop: CGFloat? = keyboard.isEmpty ? nil : keyboard.minY
        let extra = WorkspaceGeometry.composerInsets(bounds: view.bounds, safe: safe, divisions: divisions,
            occlusions: occlusions, controlsHeight: height, keyboardTop: keyboardTop)
        let center = (extra.left - extra.right) / 2
        let width = -extra.left - extra.right
        if controlsCenter.constant != center { controlsCenter.constant = center }
        if controlsWidth.constant != width {
            controlsWidth.constant = width
            preferredWidth.constant = width
        }
        let inset = safe.bottom + extra.bottom
        if bottomClearance.constant != -inset { bottomClearance.constant = -inset }
        #endif
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // UIKit briefly reattaches the old detail as the inbox moves between machines.
        guard workspace?.inboxDestination == nil else { return }
        if animated && isMovingToParent { fadeHeading(entering: true) }
        updatePressure()
        fileRecovery.update()
        subscribeIfNeeded()
    }

    override func contentScrollView(for edge: NSDirectionalRectEdge) -> UIScrollView? {
        // A collapsed split nests our navigation controller under the inbox.
        // Only one navigation bar can observe the timeline during the handoff.
        if navigationController?.navigationController != nil { return nil }
        return super.contentScrollView(for: edge)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        hasAppeared = true
        workspace?.showing(self)
        if pendingTimeline { displayTimeline(animateFollow: animated) }
        if focusOnAppear && !coveredByTool && !previewingChat {
            focusOnAppear = false
            if !composer.queuedForDelivery { composer.focus() }
        }
        markVisited()
        revealSearchIfReady()
    }

    func toolUncoveredChat() {
        guard isChatVisible else { return }
        if pendingTimeline { displayTimeline() }
        guard !previewingChat else { return }
        timeline.syncReadingAloud()
        if pendingVisit { markVisited() }
        revealSearchIfReady()
    }

    func find(_ query: String, messageID: String?) {
        pendingCitation = nil
        pendingSearch = (query, messageID)
        revealSearchIfReady()
    }

    func showCitationMessage(_ id: String) {
        pendingSearch = nil
        pendingCitation = id
        revealSearchIfReady()
    }

    private func revealSearchIfReady() {
        guard !previewingChat else { return }
        if isChatVisible, let message = pendingCitation, let detail {
            if let target = detail.items.first(where: { $0.isCitationSource(message) }) {
                pendingCitation = nil
                timeline.jumpToMessage(target.id)
            } else if activeSubscription != nil, detail.hasMoreHistory || !detail.historyGaps.isEmpty {
                if history == nil { loadEarlier(.entry(message)) }
            } else if !detail.isCached || workspace?.shellReady != true {
                pendingCitation = nil
                reportFailure(RPCError(String(localized: "This message is no longer available.")))
            }
            return
        }
        guard isChatVisible, let pendingSearch, detail != nil else { return }
        self.pendingSearch = nil
        timeline.findInThread(pendingSearch.query, messageID: pendingSearch.messageID)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if animated { fadeHeading(entering: false) }
        workspace?.saveReadingPosition(of: self)
    }

    // The title travels with the page, but the trailing buttons stay put.
    // Fade before they cross. The navigation transition also drives cancellation.
    private func fadeHeading(entering: Bool) {
        guard #available(iOS 26, *), let title = navigationItem.titleView,
              let transition = transitionCoordinator, transition.presentationStyle == .none,
              !UIAccessibility.isReduceMotionEnabled else { return }
        if entering { title.alpha = 0 }
        let started = transition.animate(alongsideTransition: { context in
            UIView.animateKeyframes(withDuration: context.transitionDuration, delay: 0) {
                UIView.addKeyframe(withRelativeStartTime: entering ? 0.8 : 0, relativeDuration: entering ? 0.2 : 0.1) {
                    title.alpha = entering ? 1 : 0
                }
            }
        }, completion: { _ in title.alpha = 1 })
        if !started { title.alpha = 1 }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        hasAppeared = false
        if view.window == nil && presentedViewController == nil && workspace?.presentedViewController == nil {
            // Closing a tool moves the chat between stacks. UIKit can put it back
            // on top before its view rejoins the window, even on the next main turn.
            DispatchQueue.main.async { [self] in
                guard !hasAppeared, viewIfLoaded?.window == nil else { return }
                if let nav = navigationController, nav.topViewController === self, nav.viewIfLoaded?.window != nil {
                    return
                }
                stop()
                workspace?.returnedToList(from: self)
            }
        }
    }

    func stop() {
        sendWarning?.cancel()
        if isViewLoaded { worktreeSetup.detach() }
        timeline.detachReadingAloud()
        if subscription != nil { workspace?.rememberVisibleText(of: self) }
        timeline.closeOutput()
        opening = nil
        subscription?.cancel()
        subscription = nil
        endPreviewDelay()
        detail?.subscription = nil
        prompts.canOperate = false
        history?.cancel()
        history = nil
        loadingHistory = nil
        pendingCitation = nil
    }

    var newDraftKey: String?
    var draftID: String { environment.id + "/" + (threadID.map { "thread/" + $0 } ?? newDraftKey ?? "new/" + project.id) }

    func insert(_ text: String) {
        loadViewIfNeeded()
        composer.insert(text)
    }

    func openOutput(_ item: TimelineItem, restoring bookmark: TimelineToolController.Bookmark? = nil) {
        // The tools can outlive this chat controller. A fork can also show its parent's command.
        guard let threadID = item.raw["threadId"].string ?? threadID else { return }
        func makeReader() -> TimelineToolController {
            let reader = TimelineToolController(item: item) { [data] id in
                try await data.item(threadID: threadID, itemID: id)
            }
            reader.resumePosition = bookmark
            if item.raw["type"] == "command_execution" {
                if self.threadID == threadID, workspace?.availableActions(for: self).contains(.files) == true {
                    reader.commandDirectory = cwd
                }
                reader.commandStream = { [data, weak workspace] id in
                    guard workspace?.catalog?.supportsCommandOutput == true else { return nil }
                    return try await data.commandOutput(threadID: threadID, itemID: id)
                }
            }
            reader.openAttachment = { [weak reader] file, siblings in
                guard let reader, let tools = reader.navigationController as? ThreadTools,
                      tools.topViewController === reader, let chat = tools.activeSource else { return }
                RichToolOutput.present(file, siblings: siblings, rpc: chat.rpc, environment: chat.environment,
                                       machine: chat.machineName, from: reader, conversation: chat.outputConversation)
            }
            return reader
        }
        if let workspace, workspace.chat === self,
           workspace.canShowInspector || workspace.hasHinge || item.raw["type"] == "command_execution" {
            workspace.showTool(.output, from: self, replacing: threadTools?.output?.displays(item) != true, make: makeReader)
        } else {
            timeline.presentReader(makeReader())
        }
    }

    private func wireActions() {
        timeline.onReadingStopped = { [weak self] in
            guard let self else { return }
            workspace?.saveReadingPosition(of: self)
        }
        timeline.onLoadEarlier = { [weak self] in self?.loadEarlier($0) }
        timeline.onReaderVisibility = { [weak self] visible in
            guard let self else { return }
            readingOutput = visible
            if !visible, pendingTimeline { displayTimeline() }
        }
        timeline.senderTitle = { [weak self] in self?.senderTitle($0) }
        timeline.onOpenSender = { [weak self] in self?.openSender($0) }
        timeline.onOpenReference = { [weak self] in self?.inspectReference($0) }
        timeline.forkAction = { [weak self] in self?.forkAction($0, at: $1) }
        timeline.showReadAloudBar = { [weak self] bar in
            guard let self else { return }
            controls.insertArrangedSubview(bar, at: controls.arrangedSubviews.count - 1)
        }
        timeline.findEntry = { [weak self] query in
            guard let self, let id = threadID, !showingCache else { return nil }
            let result = try await rpc.call("orchestration.searchThread", [
                "threadId": .string(id), "query": .string(String(query.prefix(200))), "theme": "dark"
            ])
            return result["match"]["entryId"].string
        }
        timeline.onOpenURL = { [weak self] in self?.openURL($0) }
        timeline.fileMenu = { [weak self] in self?.fileMenu($0) }
        timeline.thumbnail = { [rpc] in await AttachmentPreview.thumbnail($0, rpc: rpc) }
        if environment.permissions.contains("filesystem:read") {
            timeline.workspaceThumbnail = { [weak self] url in
                guard let self else { return nil }
                let files = WorkspaceFiles(rpc: rpc, environment: environment, cwd: cwd)
                return await AttachmentPreview.workspaceThumbnail(url, files: files)
            }
        }
        timeline.loadItem = { [weak self] itemID in
            guard let self, let threadID else { throw WorkspaceError.unavailable }
            return try await data.item(threadID: threadID, itemID: itemID)
        }
        timeline.onOpenDetails = { [weak self] in self?.openOutput($0) }
        timeline.onOpenAttachment = { [weak self] item, siblings in
            guard let self else { return }
            RichToolOutput.present(item, siblings: siblings, rpc: rpc, environment: environment, machine: machineName,
                                   from: navigationController?.topViewController ?? self, conversation: outputConversation)
        }
        timeline.makeOutput = { [weak self] item in
            guard let self, isChatVisible else { return nil }
            return InlineOutput(item: item, rpc: rpc, environment: environment, machine: machineName,
                                conversation: outputConversation)
        }
        timeline.signInHeader = { [weak self] in self?.mcpHeader($0) }
        timeline.onSelectItem = { [weak self] item in
            if item.raw["type"] == "proposed_plan", let id = item.raw["planId"].string { self?.prompts.presentPlan(id) }
            else if item.raw["type"] == "subagent" { self?.agents.open(item) }
            else if let notice = MCPSignInNotice(item) { self?.presentSignIn(notice, for: item.id) }
            else { self?.prompts.presentRequest(item) }
        }
        agents.configure(host: self) { [weak workspace] id in workspace?.openThread(id, linked: true) }
        prompts.workspace = data
        prompts.onOpenURL = { [weak self] in self?.openURL($0) }
        prompts.onOpenThread = { [weak workspace] host, id in workspace?.openThread(id, environmentID: host, linked: true) }
        if environment.permissions.contains("filesystem:write") {
            prompts.writableWorkspace = { [weak self] in self?.cwd }
        }
        prompts.canOperate = canOperate
        guard canWrite else { return }
        timeline.canRewind = { [weak self] item in
            guard let self, canOperate else { return false }
            return rewind.canRewind(item, detail: detail, catalog: workspace?.catalog)
        }
        timeline.onRewind = { [weak self] item in
            guard let self else { return }
            rewind.present(item, detail: detail, catalog: workspace?.catalog, from: self)
        }
        timeline.onQuote = { [weak self] in self?.composer.insertQuote($0) }
        timeline.onCite = { [weak self] item, body, range in
            guard let self, detail?.items.contains(where: { $0 === item }) == true else { return }
            if canCompose, let threadID,
               let source = AssistantCitation.selection(range, in: body, machine: environment.id, thread: threadID,
                                                       message: item.raw["messageId"].string ?? item.id) {
                composer.insertCitation(source)
            } else {
                composer.insertQuote((body as NSString).substring(with: range))
            }
        }
        composer.onOpenAttachment = { [weak self] item, siblings in
            guard let self else { return }
            AttachmentPreview.present(item, siblings: siblings, rpc: rpc, machine: machineName, from: self)
        }
        prompts.onRedirectChange = { [weak self] in self?.refreshComposer() }
        timeline.retryAction = { [weak self] item in self?.retryAction(item) }
        prompts.upload = { [rpc] in try await ComposerAttachment.upload($0, rpc: rpc) }
        prompts.onImplementPlan = { [weak self] threadID, planID, text in
            guard let self, let thread, thread.id == threadID, let commands = liveCommands else { throw WorkspaceError.unavailable }
            guard let selection = composer.selection else { throw WorkspaceError.noModel }
            try composer.validateSelection(selection)
            try await commands.implementPlan(thread: thread, planID: planID, text: text, selection: selection, queueCheckout: queueCheckout())
            composer.setInteractionMode("default")
            timeline.followAfterSend()
        }
        composer.onUsage = { [weak self] in
            guard let self, let workspace else { return }
            workspace.showInspector(ServerSettingsViewController(rpc: rpc, environment: environment, workspace: workspace))
        }
        composer.onSideChat = { [weak self] submission in
            guard let self, let threadID else { throw WorkspaceError.unavailable }
            try await startSideChat(from: threadID, submission: submission)
        }
        composer.onInterrupt = { [weak self] run in
            guard let self, canStopTurn, let threadID, let commands = liveCommands, thread?.activeRunId == run,
                  let workspace else { throw WorkspaceError.unavailable }
            if worktreeSetup.requestStopIfPreparing() { return }
            let checked = workspace.catalogReady && workspace.catalog?.supportsGuardedStop == true
            try await commands.stop(threadID: threadID, expectedActiveRunID: run, checked: checked)
        }
        composer.onSubmit = { [weak self] submission in
            guard let self else { throw WorkspaceError.unavailable }
            try await send(submission)
        }
    }

    private func send(_ submission: DraftSubmission) async throws {
        guard canCompose, canOperate else { throw WorkspaceError.readOnly }
        let commands = ChatCommands(rpc: rpc, subscription: activeSubscription)
        let original = thread
        let destination = original?.queueCheckout(in: cwd)
        let startsTurn = submission.delivery == .start && original?.isRunning == false
            && detail?.queuedRuns.isEmpty == true && composer.pendingSend == nil
        let readingAtSend = startsTurn ? timeline.bookmark : nil
        let attempt: PendingSend
        let created: ThreadSummary?
        if let pending = composer.pendingSend,
           try await pending.wasAccepted(detail: detail, call: { [rpc] in try await rpc.call($0, $1) }) {
            attempt = pending
            created = thread == nil ? try await data.lookupThread(pending.threadID) : nil
        } else {
            let message = submission.message
            guard activeSubscription == commands.subscription else { throw RPCSubscription.changed }
            try composer.validateSelection(submission.selection)
            if try await prompts.handleApprovalBeforeSend(text: submission.text, hasAttachments: !message.attachments.isEmpty || message.context != nil) {
                try composer.acknowledge(message)
                return
            }
            try composer.validateSelection(submission.selection)
            let checkout = try replyCheckout(for: submission)
            if case .legacy? = checkout {
                try await confirmLegacySend()
                guard workspace?.chat === self, isChatVisible, canCompose, canOperate,
                      activeSubscription == commands.subscription, composer.selection == submission.selection,
                      try replyCheckout(for: submission) == checkout else { throw RPCSubscription.changed }
            }
            let uploads = try await composer.upload(message.attachments)
            let context = try message.uploadedContext(uploads)
            guard activeSubscription == commands.subscription else { throw RPCSubscription.changed }
            guard canCompose, canOperate else { throw WorkspaceError.readOnly }
            let target: JSON? = thread == nil
                ? try await commands.launchWorkspace(submission.workspace, project: project, catalog: workspace?.catalog,
                                                     permissions: environment.permissions)
                : nil
            guard canCompose, canOperate else { throw WorkspaceError.readOnly }
            guard !workspaceMissing else { throw RPCError(String(localized: "Missing folder")) }
            guard selectedWorkspace == submission.workspace, threadID == original?.id,
                  thread?.queueCheckout(in: cwd) == destination else {
                throw ComposerProblem("The workspace changed. Check it before sending.")
            }
            guard thread?.runtimeMode == original?.runtimeMode, thread?.interactionMode == original?.interactionMode else {
                throw ComposerProblem("The chat modes changed. Review your message before sending.")
            }
            // A reopened composer owns the saved draft and can reconcile any earlier attempt.
            if workspace?.hasReplacement(for: self) == true { throw CancellationError() }
            if thread == nil {
                refreshComposer()
                try composer.validateLaunch(submission.selection)
            }
            try composer.validateSelection(submission.selection)
            guard try replyCheckout(for: submission) == checkout else { throw RPCSubscription.changed }
            attempt = try composer.beginSend(message, threadID: threadID, workspace: target, selection: submission.selection)
            if let thread, let checkout {
                let active = submission.delivery == .queue ? nil : thread.activeRunId.flatMap { detail?.rewindRuns[$0] }
                do {
                    try await commands.send(thread: thread, text: submission.text, selection: submission.selection,
                        attachments: uploads, context: context, delivery: submission.delivery, freshContext: message.freshContext,
                        messageID: attempt.messageID, checkout: checkout)
                } catch let error as RPCError where error.detail["rejected"] == true {
                    composer.rejectedSend(attempt)
                    guard error.detail["reason"] == "checkout" else { throw error }
                    if let destination, let detail, let subscription = commands.subscription {
                        showCheckoutChange(detail, .send(destination, active: active), directory: cwd, on: subscription)
                    }
                    throw ComposerProblem("Not sent · Review message")
                }
                created = nil
            } else if let target {
                updateDirectory()
                updateWorkspaceTitle()
                let id = try await commands.launch(projectID: project.id, text: submission.text, selection: submission.selection,
                    attachments: uploads, context: context, workspace: target, threadID: attempt.threadID, messageID: attempt.messageID,
                    generateTitle: submission.selection.instanceId != "devReplay", socketID: workspace?.catalog?.synchronizedSocketID)
                guard id == attempt.threadID else { throw WorkspaceError.unavailable }
                created = attempt.launchedThread(projectID: project.id, text: submission.text, selection: submission.selection)
            } else { throw WorkspaceError.unavailable }
        }
        if workspace?.hasReplacement(for: self, sentTo: attempt.threadID) == true { return }
        if let created {
            guard selectedWorkspace == attempt.workspace else {
                throw ComposerProblem("The previous message was sent. Check the new workspace before sending again.")
            }
            try composer.acknowledge(attempt.message, movingTo: environment.id + "/thread/" + created.id)
            adopt(created, attempt: attempt)
        } else {
            try composer.acknowledge(attempt.message)
            timeline.followAfterSend(from: isChatVisible ? readingAtSend : nil)
        }
    }

    func adopt(_ created: ThreadSummary, attempt: PendingSend) {
        let previousDraftID = draftID
        thread = created
        linkReviewAfterSend(attempt.message.text)
        workspace?.selectCreated(created.id, replacing: previousDraftID, from: self)
        updateHeading()
        refreshComposer()
        if viewIfLoaded?.window != nil { subscribeIfNeeded() }
        timeline.followAfterSend()
    }

    private var outputConversation: OutputConversation? {
        guard let id = threadID, canCompose, canOperate, thread?.archivedAt == nil else { return nil }
        return OutputConversation(threadID: id) { [weak self] text in
            guard let self, workspace?.chat === self, canCompose, let commands = liveCommands,
                  let thread, thread.id == id, thread.archivedAt == nil else { throw WorkspaceError.readOnly }
            guard let selection = composer.selection else { throw WorkspaceError.noModel }
            try composer.validateSelection(selection)
            try await commands.send(thread: thread, text: text, selection: selection, delivery: .queue,
                                    checkout: .guarded(queueCheckout()))
            timeline.followAfterSend()
        }
    }

    func markVisited() {
        pendingVisit = coveredByTool || previewingChat
        guard !pendingVisit else { return }
        // Either the first live snapshot or the push can finish first. Visit once both are ready.
        guard hasAppeared, canOperate, let threadID, viewIfLoaded?.window != nil else { return }
        Task { [commands] in try? await commands.visit(threadID: threadID) }
    }

    // Let the data actor start the selected chat while UIKit builds its navigation stack.
    // The stream keeps only the newest projection until the view is ready to consume it.
    func prepareThread() {
        guard let id = threadID, subscription == nil, opening == nil else { return }
        let needsPreview = detail == nil
        let layout = needsPreview ? workspace?.initialLayout(in: timeline, thread: id) : nil
        opening = Task.detached(priority: .userInitiated) { [data] in
            await data.thread(id, includePreview: needsPreview) { items in layout?.prepare(items) }
        }
    }

    private func endPreviewDelay(showSaved: Bool = false) {
        previewDelay?.cancel()
        previewDelay = nil
        let saved = preview
        preview = nil
        if showSaved, let saved { apply(saved) }
    }

    private func subscribeIfNeeded() {
        guard let id = threadID, subscription == nil else { return }
        prepareThread()
        guard let opening else { return }
        self.opening = nil
        streamError = nil
        // A retired live reply can be hundreds of lines behind. Give a fast sync
        // first paint, but keep saved messages available on slower connections.
        if workspace?.shellReady == true {
            previewDelay = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
                guard !Task.isCancelled, let self else { return }
                endPreviewDelay(showSaved: true)
                updateBanner()
            }
        }
        subscription = Task { [weak self] in
            do {
                for try await next in await opening.value {
                    guard !Task.isCancelled, let self, threadID == id else { return }
                    if previewDelay != nil, next.subscription != nil {
                        endPreviewDelay()
                    } else if previewDelay != nil, detail == nil, timeline.followsLatest,
                              thread?.isRunning == true || next.thread.isRunning {
                        preview = next
                        continue
                    }
                    apply(next)
                }
                guard !Task.isCancelled else { return }
                self?.streamError = String(localized: "Thread updates stopped. Tap to retry.")
            } catch {
                guard !Task.isCancelled else { return }
                self?.streamError = error.localizedDescription
            }
            self?.endPreviewDelay(showSaved: true)
            self?.detail?.subscription = nil
            if let self, workspace?.chat === self { workspace?.dismissWaitingTools() }
            self?.updateBanner()
            self?.refreshComposer()
        }
        setConnectionMessage(workspace?.connectionMessage)
        if detail != nil { updateHeading() }
    }

    func retryIfNeeded() {
        guard streamError != nil else { return }
        stop()
        subscribeIfNeeded()
    }

    private func apply(_ next: ThreadDetail) {
        let old = detail
        let wasWritable = canCompose
        let moved = thread?.projectId != next.thread.projectId
        if next.isCached, moved { return }
        detail = next
        thread = next.thread
        if moved, let destination = workspace?.project(next.thread.projectId) { project = destination }
        let checkoutChanged = moved || old?.thread.worktreePath != next.thread.worktreePath
        if checkoutChanged || old?.thread.branch != next.thread.branch {
            threadTools?.refreshLocation()
        }
        let subscriptionChanged = old?.subscription != next.subscription
        if moved || subscriptionChanged || old?.isCached != next.isCached { updateBanner() }
        let runningChanged = old?.thread.isRunning != next.thread.isRunning
        let turnChanged = old?.thread.activeRunId != next.thread.activeRunId
        let queuedRunsChanged = old?.queuedRuns != next.queuedRuns
        let queueChanged = queuedRunsChanged || old?.queuedItems != next.queuedItems ||
            old?.resumableRunID != next.resumableRunID || old?.pendingRequests.isEmpty != next.pendingRequests.isEmpty ||
            turnChanged
        if queueChanged || checkoutChanged || subscriptionChanged {
            queue.contextMenuInteraction?.dismissMenu()
            if queue.isTracking { queue.cancelTracking(with: nil) }
        }
        if old != nil, turnChanged || runningChanged || subscriptionChanged {
            composer.cancelTurnTracking()
            if old?.thread.isRunning == true { expireTurnActions() }
        }
        if moved || subscriptionChanged || runningChanged || old?.thread.title != next.thread.title || old?.thread.branch != next.thread.branch {
            updateHeading()
        }
        if checkoutChanged || subscriptionChanged || wasWritable != canCompose || runningChanged || turnChanged ||
            old?.stopRequest != next.stopRequest || old?.workspaceFailure != next.workspaceFailure ||
            old?.runningModel != next.runningModel ||
            old?.supportsSteer != next.supportsSteer || old?.lockedProviderID != next.lockedProviderID || old?.isCached != next.isCached ||
            old?.thread.modelSelection != next.thread.modelSelection || old?.thread.runtimeMode != next.thread.runtimeMode ||
            old?.thread.interactionMode != next.thread.interactionMode || old?.thread.archivedAt != next.thread.archivedAt {
            refreshComposer()
        } else {
            agents.update(detail: next, canOperate: canOperate, catalog: workspace?.catalog)
            if old?.thread.status != next.thread.status || turnChanged || queuedRunsChanged || old?.items.count != next.items.count {
                worktreeSetup.update()
            }
            if queueChanged { updateQueue(queue, detail: next) }
        }
        if subscriptionChanged || (old?.thread.isRunning == true && !next.thread.isRunning) { markVisited() }
        if checkoutChanged || subscriptionChanged || runningChanged || turnChanged {
            threadTools?.refreshAgentActivity()
        }
        if old?.checkpoints != next.checkpoints { git?.update(checkpoints: next.checkpoints) }
        settings?.update(next.thread, sequence: next.sequence)
        guest.display(next.thread)
        goal.update()
        controls.includeVisibleRows()
        prompts.display(next)
        if old?.items.isEmpty != next.items.isEmpty { updateEmptyState() }
        displayTimeline()
        if turnChanged, prompts.isHidden {
            announceActivity(next.activityAnnouncement(after: old))
        }
        if composer.preferences.streamingHaptics, canGiveFeedback,
           streamingHaptics.tick(from: old, to: next, at: CACurrentMediaTime()) {
            UISelectionFeedbackGenerator(view: view).selectionChanged()
        }
        if subscriptionChanged { workspace?.restoreToolIfReady() }
        if let old, subscriptionChanged || old.nonForkableProviderThreadIDs != next.nonForkableProviderThreadIDs {
            timeline.refreshReplyActions()
        }
        revealSearchIfReady()
    }

    private func displayTimeline(animateFollow: Bool = false) {
        // Show the first live page immediately. Keep receiving tokens while it
        // slides in, then follow the latest line once the push finishes.
        let opening = !hasAppeared && timeline.followingLivePage && transitionCoordinator?.isAnimated == true
        pendingTimeline = opening || coveredByTool || (readingOutput && view.window?.traitCollection.horizontalSizeClass == .compact)
        guard !pendingTimeline, let detail else { return }
        timeline.display(detail, loading: loadingHistory, animateFollow: animateFollow)
    }

    private func loadEarlier(_ request: TimelineRequest) {
        guard history == nil, let id = threadID, detail != nil, !showingCache else { return }
        loadingHistory = request
        history = Task { [weak self, data] in
            do {
                switch request {
                case .earlier: try await data.loadOlder(id)
                case .entry(let target): try await data.loadOlder(id, throughEntryID: target)
                case .gap(let seam): try await data.loadOlder(id, gapBefore: seam)
                case .work(let anchor): try await data.loadOlder(id, workAnchor: anchor)
                }
            } catch {
                if !Task.isCancelled {
                    if case .entry(let target) = request, self?.pendingCitation == target { self?.pendingCitation = nil }
                    self?.reportFailure(error)
                }
            }
            guard !Task.isCancelled, let self else { return }
            // The history publication can still be in transit to the visible chat.
            if case .entry(let target) = request, pendingCitation == target, let subscription = activeSubscription,
               let loaded = await data.liveThread(id, on: subscription), !Task.isCancelled, pendingCitation == target,
               !loaded.items.contains(where: { $0.isCitationSource(target) }) {
                pendingCitation = nil
                reportFailure(RPCError(String(localized: "This message is no longer available.")))
            }
            guard !Task.isCancelled else { return }
            history = nil
            loadingHistory = nil
            displayTimeline()
            if let pendingCitation, request != .entry(pendingCitation) { revealSearchIfReady() }
        }
        displayTimeline()
    }

    func updatePressure() {
        guard isViewLoaded, warning != workspace?.sidebar.warning else { return }
        warning = workspace?.sidebar.warning
        actionButton.accessibilityValue = warning?.title
        actionButton.updateChatButton()
        if #available(iOS 26.0, *) {
            var badge: UIBarButtonItem.Badge? = warning == nil ? nil : .indicator()
            badge?.backgroundColor = .systemOrange
            actionButton.badge = badge
        } else {
            actionButton.tintColor = warning == nil ? nil : .warningInk
        }
        updateHeading()
    }

    private func updateEmptyState() {
        if thread != nil, detail == nil, let workspace, !workspace.shellReady,
           !workspace.waitingForInitialShell, !workspace.isReconnecting {
            empty.isHidden = false
            empty.text = String(localized: "Reconnect to load messages")
            return
        }
        empty.isHidden = bannerMessage != nil || thread == nil || detail?.items.isEmpty == false || (detail == nil && syncingOnOpen)
        guard !empty.isHidden else { return }
        if let detail {
            empty.text = detail.thread.isRunning ? String(localized: "Working…") : String(localized: "No messages yet")
        } else {
            empty.text = String(localized: "Loading thread…")
        }
    }

    private var usesTitleButton: Bool {
        if #unavailable(iOS 26) { return true }
        guard let workspace, workspace.isCollapsed, !workspace.hasHinge,
              !traitCollection.preferredContentSizeCategory.isAccessibilityCategory else { return false }
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            // The cover can lay out before the first hinge update. A custom title
            // sharing the clock's row can trap UIKit in a navigation bar layout loop.
            guard let window = workspace.viewIfLoaded?.window else { return false }
            return window.edgeInsets(for: .bar(onEdge: UIRectEdge.top, extent: 48)).top >= window.safeAreaInsets.top
        }
        #endif
        return true
    }

    func updateHeading() {
        let title = thread?.title ?? String(localized: "New thread")
        let identity = workspace?.machineHeading
        // Keep the distinguishing port or ID visible when two long machine names match.
        let host = identity.map { machine in
            if let suffix = machine.suffix, machine.name.count > 16 { return "…" + suffix }
            return machine.name
        }
        let projectName = checkoutProject ?? CheckoutPath.folderName(cwd)
        composer.destination = checkoutLabel
        // Find hides the controls, including the connection banner.
        let status: String?
        var working = false
        if let bannerMessage {
            status = finding ? bannerMessage : nil
        } else if !prompts.isHidden {
            status = String(localized: "Needs attention")
        } else {
            working = thread?.isRunning == true && warning == nil
            status = working ? String(localized: "Working") : nil
        }
        let subtitle = [host, warning?.title ?? status, projectName, host == nil ? thread?.branch : nil]
            .compactMap { $0 }.joined(separator: " · ")
        // The cover and large text sizes use the system title. Keep the
        // destination together there and in the compact title button.
        var caption = AttributedString(subtitle)
        if working, let host, workspace?.isCollapsed == true || workspace?.hasHinge == true,
           let image = UIImage(systemName: "progress.indicator", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10)) {
            let mark = NSTextAttachment()
            mark.image = image.withTintColor(.additionInk, renderingMode: .alwaysOriginal)
            mark.accessibilityLabel = status
            caption = AttributedString(host + " ") + AttributedString(buttonTitle: NSAttributedString(attachment: mark))
                + AttributedString(" " + projectName)
        }
        updateEmptyState()
        if #available(iOS 26, *) {
            if navigationItem.title != title { navigationItem.title = title }
            if !usesTitleButton {
                if navigationItem.titleView != nil { navigationItem.titleView = nil }
                if let host { caption.emphasizeMachine(host, condensed: navigationItem.titleMenuProvider != nil) }
                navigationItem.attributedSubtitle = caption
                return
            }
            if navigationItem.titleView == nil {
                navigationItem.attributedSubtitle = nil
                navigationItem.subtitle = nil
            }
        }
        if navigationItem.titleView == nil { navigationItem.titleView = heading }
        var config = UIButton.Configuration.plain()
        config.contentInsets = .init(top: 4, leading: 0, bottom: 4, trailing: 0)
        config.titleAlignment = .leading
        config.titleLineBreakMode = .byTruncatingMiddle
        config.subtitleLineBreakMode = .byTruncatingTail
        let size = min(18, UIFont.preferredFont(forTextStyle: .subheadline).pointSize)
        config.attributedTitle = AttributedString(title, attributes: AttributeContainer()
            .font(UIFont.systemFont(ofSize: size, weight: .semibold)).foregroundColor(UIColor.label))
        caption.font = .navigationCaption
        caption.foregroundColor = .secondaryLabel
        if let host { caption.emphasizeMachine(host) }
        config.attributedSubtitle = caption
        heading.configuration = config
        for label in [heading.titleLabel, heading.subtitleLabel] {
            label?.adjustsFontSizeToFitWidth = true
            label?.minimumScaleFactor = 0.87
        }
        // The navigation bar can keep the narrow draft title's frame after the first send.
        heading.sizeToFit()
        navigationController?.navigationBar.setNeedsLayout()
        heading.isUserInteractionEnabled = thread != nil
        heading.accessibilityTraits = thread == nil ? .header : [.button, .header]
        heading.accessibilityLabel = [title, subtitle].joined(separator: ", ")
        heading.largeContentTitle = [title, subtitle].joined(separator: "\n")
        heading.accessibilityHint = thread == nil ? nil : String(localized: "Your messages")
    }

    var showingCache: Bool { detail?.isCached == true || workspace?.showingCache == true }

    var canReviewChanges: Bool {
        threadID != nil && environment.permissions.contains("filesystem:read")
            && workspace?.availableActions(for: self).contains(.changes) == true
    }

    func updateProject() {
        if let value = workspace?.project(thread?.projectId ?? project.id), project != value {
            project = value
            updateHeading()
            threadTools?.refreshLocation()
            if isViewLoaded { updateBanner() }
        }
        // A draft stays readable when its project disappears. Refresh Send
        // even if the same project returns without any changes.
        refreshComposer()
    }

    func setConnectionMessage(_ message: String?) {
        let changed = connectionMessage != message
        connectionMessage = message
        guard isViewLoaded else { return }
        if changed {
            timeline.refreshReplyActions()
            NotificationCenter.default.post(name: TerminalViewController.insertionChanged, object: self)
        }
        updateBanner()
        refreshComposer()
    }

    private var syncingThread: Bool {
        streamError == nil && connectionMessage == nil && thread != nil &&
            workspace?.shellReady == true && activeSubscription == nil
    }

    private var needsDraftRetry: Bool { canDirectTurn && composer.draftUnavailable }

    private var bannerMessage: String? {
        if needsDraftRetry { return String(localized: "Couldn’t load the draft.") }
        if let error = streamError ?? connectionMessage { return error }
        if syncingThread && !syncingOnOpen { return String(localized: "Syncing this chat…") }
        return showingCache ? String(localized: "Showing saved messages") : nil
    }

    private func updateBanner() {
        goal.update()
        updateBarButtons()
        var message = bannerMessage
        if !needsDraftRetry, streamError == nil, workspace?.isReconnecting == true {
            message = String(localized: "Reconnecting… Retry now")
        }
        guard (banner.isHidden ? nil : banner.configuration?.title) != message else { return }
        banner.isHidden = message == nil
        controls.includeVisibleRows()
        updateHeading()
        guard let message else { return }
        let syncing = !needsDraftRetry && syncingThread
        var config = UIButton.Configuration.plain()
        config.title = message
        config.image = UIImage(systemName: syncing ? "hourglass" : "arrow.clockwise")
        config.imagePadding = 8
        config.titleLineBreakMode = .byTruncatingTail
        config.baseForegroundColor = syncing ? .label : .warningInk
        banner.configuration = config
        banner.menu = workspace?.recoveryRoutes.map { UIMenu(children: [$0]) }
        banner.isUserInteractionEnabled = !syncing
        banner.accessibilityTraits = syncing ? .staticText : .button
        banner.accessibilityHint = needsDraftRetry ? String(localized: "Retry")
            : syncing ? nil : String(localized: "Retry connection")
    }

    private var forceStop: ForceStop? {
        guard let workspace, workspace.chat === self, let detail, let stop = detail.stopRequest,
              stop.unresponsive else { return nil }
        return ForceStop(on: workspace, thread: detail.thread.id, run: stop.run, subscription: activeSubscription)
    }

    func updateStopNotice() {
        guard isViewLoaded, let stop = detail?.stopRequest, activeSubscription != nil else {
            stopNotice.isHidden = true
            return
        }
        let stopping = threadID.map { workspace?.forceStopping.contains($0) == true } ?? false
        let allowed = !stopping && forceStop != nil
        var config = UIButton.Configuration.plain()
        config.title = allowed ? String(localized: "Not responding to Stop · Force stop") :
            stop.unresponsive && !stopping ? String(localized: "Not responding to Stop") : String(localized: "Stopping…")
        config.baseForegroundColor = allowed ? .deletionInk : .secondaryLabel
        stopNotice.configuration = config
        stopNotice.isUserInteractionEnabled = allowed
        stopNotice.accessibilityTraits = allowed ? .button : .staticText
        stopNotice.isHidden = false
        controls.includeVisibleRows()
    }

    func refreshComposer() {
        guard isViewLoaded else { return }
        workspaceRecovery.update()
        worktreeSetup.update()
        updateStopNotice()
        agents.update(detail: detail, canOperate: canOperate, catalog: workspace?.catalog)
        prompts.commands = liveCommands ?? commands
        prompts.canOperate = canOperate
        if let detail { updateQueue(queue, detail: detail) }
        composer.view.isHidden = !canCompose
        let catalog = workspace?.catalog?.forProject(project)
        goal.catalog = catalog
        let choice: ChatSelection?
        if detail?.isCached == true, workspace?.connected == false {
            choice = detail?.offlineModel?.choice
        } else if let thread {
            choice = thread.modelSelection.flatMap {
                catalog?.selection(modelSelection: $0, runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode)
            }
        } else {
            choice = catalog?.defaultSelection
        }
        composer.threadID = threadID
        updateDirectory()
        composer.update(catalog: catalog, selection: choice, isRunning: thread?.isRunning == true,
                        canSend: canDirectTurn && canOperate && thread?.archivedAt == nil && workspace?.catalogReady == true,
                        catalogReady: workspace?.catalogReady == true,
                        lockedProviderID: detail?.lockedProviderID,
                        supportsSteer: thread?.activeRunId != nil && detail?.supportsSteer == true &&
                            workspace?.catalog?.supportsTargetedSteer == true,
                        redirectingApproval: prompts.redirectingApproval, runningModel: detail?.runningModel)
        updateWorkspaceTitle()
    }

    func updateWorkspaceTitle() {
        fileRecovery.update()
        let newDraft = thread == nil && canCompose
        let missing = newDraft && workspace?.shellReady == true && workspace?.project(project.id)?.raw["archivedAt"] != .null
        start.isHidden = !newDraft || missing || project.isScratch(root: workspace?.catalog?.scratchWorkspaceRoot)
        copyProject.isHidden = !newDraft || workspace?.sidebar.canDraft != true || workspace?.requiresSignIn == true
        draftActions.isHidden = start.isHidden && copyProject.isHidden
        if !copyProject.isHidden {
            let title = composer.pendingSend == nil && !composer.queuedForDelivery
                ? String(localized: "Copy to Project…") : String(localized: "Saved on this device")
            var copy = UIButton.Configuration.plain()
            copy.image = UIImage(systemName: "doc.on.doc")
            copy.imagePadding = 6
            copy.contentInsets = .init(top: 4, leading: 6, bottom: 4, trailing: 6)
            copy.titleLineBreakMode = .byWordWrapping
            copy.title = missing ? String(localized: "Project unavailable") : title
            if missing {
                copy.subtitle = title
                copy.baseForegroundColor = .warningInk
            }
            copyProject.configuration = copy
        }
        controls.includeVisibleRows()
        guard !start.isHidden else { return }
        start.isEnabled = canOperate && !composer.queuedForDelivery
        let useWorktree = workspace?.catalog?.prefersWorktree(for: project) == true
        var config = UIButton.Configuration.plain()
        config.title = selectedWorkspace.map(NewWorkspacePicker.title(for:)) ?? (useWorktree ? String(localized: "New worktree") : String(localized: "Current checkout"))
        config.image = UIImage(named: "t3-git-branch")
        config.imagePadding = 6
        config.baseForegroundColor = .secondaryLabel
        config.titleLineBreakMode = .byTruncatingMiddle
        start.configuration = config
    }

    func updateCopyAvailability(_ available: Bool) {
        if copyProject.isEnabled != available { copyProject.isEnabled = available }
    }

    func chooseWorkspace() {
        guard canOperate, !composer.queuedForDelivery else { return }
        let useWorktree = workspace?.catalog?.prefersWorktree(for: project) == true
        let selection: JSON = selectedWorkspace ?? ["type": useWorktree ? "worktree" : "root"]
        let picker = NewWorkspacePicker(rpc: rpc, project: project, selection: selection, pinCurrentBranch: true) { [weak self] in
            guard let self, canOperate, !composer.queuedForDelivery else { return }
            selectedWorkspace = $0
        }
        presentWorkspaceSheet(picker)
    }
}

extension UIBarButtonItem {
    // Each fold adds more trait registrations to standard image items. Keep a
    // single button in the bar and let UIKit handle the native Back item.
    func installDuoButton() {
        var style = UIButton.Configuration.plain()
        style.contentInsets = .zero
        style.cornerStyle = .capsule
        let button = UIButton(configuration: style)
        if let primaryAction { button.addAction(primaryAction, for: .primaryActionTriggered) }
        button.menu = menu
        button.showsMenuAsPrimaryAction = primaryAction == nil
        button.accessibilityIdentifier = accessibilityIdentifier
        button.accessibilityHint = accessibilityHint
        button.frame.size = CGSize(width: 44, height: 44)
        for dimension in [button.widthAnchor, button.heightAnchor] {
            let minimum = dimension.constraint(greaterThanOrEqualToConstant: 44)
            minimum.priority = .init(999)
            minimum.isActive = true
        }
        customView = button
        updateChatButton()
    }

    fileprivate func updateChatButton() {
        guard let button = customView as? UIButton else { return }
        var style = button.configuration
        style?.image = image ?? primaryAction?.image
        style?.baseForegroundColor = isSelected ? .appBackground : accessibilityValue == nil ? .label : .warningInk
        style?.background.backgroundColor = isSelected ? .tintColor : .clear
        button.configuration = style
        button.accessibilityLabel = accessibilityLabel ?? primaryAction?.title ?? title
        button.accessibilityValue = accessibilityValue
        button.isSelected = isSelected
        button.isEnabled = isEnabled
    }
}
