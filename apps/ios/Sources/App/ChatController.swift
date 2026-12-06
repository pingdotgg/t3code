import UIKit

final class ChatController: UIViewController {
    weak var workspace: WorkspaceController?
    private(set) var project: Project
    let environment: SavedEnvironment
    var machineName: String { composer.destination ?? environment.name }
    let commands: ChatCommands
    let rpc: RPCClient
    let data: WorkspaceData
    private(set) var thread: ThreadSummary?
    var reviewOrigin: ReviewItem?
    var threadID: String? { thread?.id }
    var cwd: String {
        if let thread { return thread.worktreePath ?? project.workspaceRoot }
        return composer.selectedWorkspace?["worktreePath"].string ?? project.workspaceRoot
    }
    var canWrite: Bool { workspace?.canWrite == true }
    private(set) var detail: ThreadDetail?
    private(set) var hasAppeared = false
    let timeline = TimelineViewController()
    let composer = ComposerViewController()
    let prompts = PromptBar()
    let agents = AgentBar()
    var canCompose: Bool {
        guard canWrite, thread?.isProviderAgent != true else { return false }
        let state = thread?.raw["handoff"]["state"].string
        return state != "departing" && state != "departed"
    }
    private var canOperate: Bool { canWrite && !showingCache && workspace?.connected == true }
    var canManageGoal: Bool { canOperate && canCompose && streamError == nil && connectionMessage == nil }
    private lazy var goal = ThreadGoalBar(chat: self)
    private lazy var fileRecovery = FileRecoveryButton(chat: self)
    private let guest = GuestStatusButton()
    private lazy var rewind = ThreadRewind(commands: commands, data: data, composer: composer)
    private let banner = UIButton(type: .system)
    private let queue = UIButton(type: .system)
    private let start = UIButton(type: .system)
    private let empty = UILabel()
    private lazy var heading = UIButton(type: .system)
    weak var git: GitViewController?
    var threadTools: ThreadTools?
    weak var settings: ThreadSettingsViewController?
    private var pendingSearch: (query: String, messageID: String?)?
    var selectedWorkspace: JSON? {
        get {
            loadViewIfNeeded()
            return composer.selectedWorkspace
        }
        set {
            loadViewIfNeeded()
            composer.selectedWorkspace = newValue
            composer.cwd = cwd
            timeline.cwd = cwd
            updateWorkspaceTitle()
        }
    }
    private var subscription: Task<Void, Never>?
    private var history: Task<Void, Never>?
    private var loadingHistory: TimelineRequest?
    private var streamError: String?
    private(set) var connectionMessage: String?
    private var focusOnAppear: Bool
    private(set) weak var switchControl: UIButton?
    private var timelineTop: NSLayoutConstraint?
    private lazy var showList = UIBarButtonItem(primaryAction: UIAction(
        title: String(localized: "Threads"), image: UIImage(systemName: "sidebar.left")
    ) { [weak self] _ in self?.workspace?.showPairList() })
    private var bottomClearance: NSLayoutConstraint!
    private var keyboardBottom: NSLayoutConstraint!
    private weak var otherPaneInput: UIView?
    private var finding = false
    private lazy var controls = UIStackView(arrangedSubviews: [banner, guest, agents, queue, goal, start, fileRecovery, composer.view])
    private var controlsCenter: NSLayoutConstraint!
    private var controlsWidth: NSLayoutConstraint!
    private var preferredWidth: NSLayoutConstraint!
    var sideClose: UIBarButtonItem? { didSet { viewIfLoaded?.setNeedsLayout() } }
    var visitReturnButton: UIBarButtonItem? { didSet { viewIfLoaded?.setNeedsLayout() } }
    private lazy var actionButton = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] done in
            guard let self else { done([]); return }
            var items = actions()
            if !showsToolsButton, let menu = toolsMenu() { items.insert(menu, at: 0) }
            done(items)
        }
    ]))
    private lazy var toolsButton = UIBarButtonItem(image: UIImage(systemName: "sidebar.right"), menu: UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] done in done(self?.tools() ?? []) }
    ]))
    private lazy var composeButton = UIBarButtonItem(systemItem: .compose, primaryAction: UIAction { [weak self] _ in
        if let self { workspace?.startFreshDraft(project) }
    })

    init(workspace: WorkspaceController, project: Project, thread: ThreadSummary?) {
        self.workspace = workspace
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

    override func viewDidLoad() {
        super.viewDidLoad()
        workspace?.restoreReadingPosition(of: self)
        view.backgroundColor = .black
        if #unavailable(iOS 26) {
            heading.addAction(UIAction { [weak self] _ in self?.timeline.showMessageIndex() }, for: .touchUpInside)
            registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateHeading() }
            navigationItem.titleView = heading
        }
        actionButton.title = String(localized: "Thread actions")
        actionButton.accessibilityLabel = actionButton.title
        actionButton.accessibilityIdentifier = "thread.actions"
        toolsButton.title = String(localized: "Workspace tools")
        toolsButton.accessibilityLabel = toolsButton.title
        toolsButton.accessibilityIdentifier = "thread.tools"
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
        banner.addAction(UIAction { [weak self] _ in self?.workspace?.retry() }, for: .touchUpInside)
        queue.isHidden = true
        queue.showsMenuAsPrimaryAction = true
        for button in [banner, queue, start] {
            let height = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
            height.priority = .init(999)
            height.isActive = true
        }
        start.addAction(UIAction { [weak self] _ in self?.chooseWorkspace() }, for: .touchUpInside)
        guest.addAction(UIAction { [weak self] _ in self?.shareThread() }, for: .touchUpInside)
        controls.axis = .vertical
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
        preferredWidth.priority = .defaultHigh
        keyboardBottom = controls.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        keyboardBottom.priority = .init(999)
        keyboardBottom.identifier = "chat.followKeyboard"
        let restingBottom = controls.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        restingBottom.priority = .init(998)
        let center = NotificationCenter.default
        for name in [UITextField.textDidBeginEditingNotification, UITextView.textDidBeginEditingNotification] {
            center.addObserver(self, selector: #selector(editingBegan(_:)), name: name, object: nil)
        }
        bottomClearance = controls.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor)
        // A request can arrive while Find has replaced the composer.
        let chatBottom = prompts.bottomAnchor.constraint(equalTo: controls.topAnchor)
        let findBottom = prompts.bottomAnchor.constraint(equalTo: controls.bottomAnchor)
        timeline.onFindVisibility = { [weak self] searching in
            self?.finding = searching
            self?.updateKeyboardAnchor()
            self?.controls.isHidden = searching
            self?.updateHeading()
            self?.placeJumpButton()
            (searching ? chatBottom : findBottom).isActive = false
            (searching ? findBottom : chatBottom).isActive = true
        }
        NSLayoutConstraint.activate([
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
        composer.view.isHidden = !canCompose
        placeJumpButton()
        composer.configure(draftID: draftID, rpc: rpc)
        if threadID == nil { reviewOrigin = composer.reviewOrigin }
        wireActions()
        updateHeading()
        setConnectionMessage(workspace?.connectionMessage)
    }

    @objc private func editingBegan(_ notification: Notification) {
        guard let input = notification.object as? UIView, let window = view.window, input.window === window else { return }
        // Both chats need to stay editable when either composer has focus.
        var owner: UIResponder? = input
        while let current = owner, !(current is ChatController) { owner = current.next }
        if owner === self { workspace?.editing(self, input: input) }
        otherPaneInput = owner == nil ? input : nil
        updateKeyboardAnchor()
    }

    private func updateKeyboardAnchor() {
        // Sidebar search can leave the chat in place. A paired terminal needs both panes above the keyboard.
        let follow = finding || workspace?.isPaired == true || splitViewController?.isCollapsed != false || otherPaneInput?.window == nil
        if keyboardBottom.isActive != follow { keyboardBottom.isActive = follow }
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        updateKeyboardAnchor()
        updateBarButtons()
    }

    private func toolsMenu() -> UIMenu? {
        guard !showingCache else { return nil }
        let items = tools()
        guard !items.isEmpty else { return nil }
        return UIMenu(title: String(localized: "Workspace tools"), image: UIImage(systemName: "sidebar.right"), children: items)
    }

    private var showsToolsButton: Bool {
        if #available(iOS 27, *), view.window?.traitCollection.horizontalSizeClass == .compact { return false }
        return workspace?.isPaired != true
    }

    private var switchInBar: Bool {
        if workspace?.pairedRoot.canShowBesideChat == true || view.bounds.height < 520 { return true }
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            return view.reservedRegions(kind: .division).contains { $0.frame.width > $0.frame.height }
        }
        #endif
        return false
    }

    private func updateBarButtons() {
        let destination = workspace?.switchButton(for: self)
        let compact = destination != nil && switchInBar
        let swap = compact ? nil : destination?.button
        let leading: UIBarButtonItem?
        let closeVisit = workspace?.isMainRoot(self) == true ? visitReturnButton : nil
        if swap !== switchControl || (swap != nil && swap?.superview !== view) || timelineTop == nil {
            timelineTop?.isActive = false
            if switchControl?.superview === view { switchControl?.removeFromSuperview() }
            switchControl = swap
            if let swap {
                view.addSubview(swap)
                let safe = view.safeAreaLayoutGuide
                NSLayoutConstraint.activate([
                    swap.topAnchor.constraint(equalTo: safe.topAnchor),
                    swap.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
                    swap.trailingAnchor.constraint(equalTo: safe.trailingAnchor)
                ])
            }
            timelineTop = timeline.view.topAnchor.constraint(equalTo: swap?.bottomAnchor ?? view.safeAreaLayoutGuide.topAnchor)
            timelineTop?.isActive = true
        }
        if workspace?.isPaired == true {
            // The title menu already contains thread actions and workspace tools.
            let item = compact ? destination?.barItem : nil
            if navigationItem.rightBarButtonItem !== item || (navigationItem.rightBarButtonItems?.count ?? 0) > 1 {
                navigationItem.rightBarButtonItems = item.map { [$0] }
            }
        } else {
            let showTools = showsToolsButton
            if navigationItem.rightBarButtonItem !== actionButton || navigationItem.rightBarButtonItems?.count != (showTools ? 2 : 1) {
                navigationItem.rightBarButtonItems = showTools ? [actionButton, toolsButton] : [actionButton]
            }
        }
        if destination != nil && workspace?.pairedRoot.canShowBesideChat == false {
            leading = showList
        } else if compact, navigationItem.titleMenuProvider != nil {
            // The named switch returns to both chats. Close stays in the title menu.
            leading = nil
        } else {
            let showCompose = canWrite && thread != nil && splitViewController?.isCollapsed == false
                && (view.bounds.width >= 500 || workspace?.hasHinge == true)
            leading = workspace?.sideChat === self ? sideClose : closeVisit ?? (workspace?.hasInspector == true ? showList : (showCompose ? composeButton : nil))
        }
        if navigationItem.leftBarButtonItem !== leading {
            navigationItem.leftItemsSupplementBackButton = closeVisit == nil
            navigationItem.leftBarButtonItem = leading
        }
    }

    #if canImport(UIKit, _version: 9127.0.85)
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard #available(iOS 27.1, *), view.window != nil else { return }
        // Use the measured stack and keyboard guide. Reading the current stack
        // origin here would undo a correction on the very next layout pass.
        var safe = view.safeAreaInsets
        safe.bottom = max(safe.bottom, view.edgeInsets(for: .bar(onEdge: UIRectEdge.bottom, extent: 48)).bottom)
        let keyboard = view.keyboardLayoutGuide.layoutFrame
        composer.shortViewport = keyboard.height > safe.bottom && keyboard.minY < 520
        let divisions = view.reservedRegions(kind: .division).map { $0.frame }
        let occlusions = view.reservedRegions(kind: .occlusion).map { $0.frame }
        let height = prompts.bounds.height + (finding ? 0 : controls.bounds.height)
        let keyboardTop: CGFloat? = keyboardBottom.isActive && !keyboard.isEmpty ? keyboard.minY : nil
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
    }
    #endif

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        fileRecovery.update()
        subscribeIfNeeded()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        workspace?.showing(self)
        if !hasAppeared {
            hasAppeared = true
            workspace?.sessions?.restorePairIfNeeded()
        }
        if focusOnAppear { focusOnAppear = false; composer.focus() }
        markVisited()
        revealSearchIfReady()
    }

    func find(_ query: String, messageID: String?) {
        pendingSearch = (query, messageID)
        revealSearchIfReady()
    }

    private func revealSearchIfReady() {
        guard let pendingSearch, detail != nil, viewIfLoaded?.window != nil else { return }
        self.pendingSearch = nil
        timeline.findInThread(pendingSearch.query, messageID: pendingSearch.messageID)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        workspace?.saveReadingPosition(of: self)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if view.window == nil && presentedViewController == nil && workspace?.presentedViewController == nil {
            // Keep receiving this conversation while its reader is open.
            if navigationController?.topViewController is ChatOutput { return }
            stop()
            workspace?.returnedToList(from: self)
        }
    }

    func stop() {
        subscription?.cancel()
        subscription = nil
        history?.cancel()
        history = nil
        loadingHistory = nil
    }

    var newDraftKey: String?
    var draftID: String { environment.id + "/" + (threadID.map { "thread/" + $0 } ?? newDraftKey ?? "new/" + project.id) }

    func insert(_ text: String) {
        loadViewIfNeeded()
        composer.insert(text)
    }

    private func wireActions() {
        composer.onChanges = { [weak self] in
            guard let self, canReviewChanges else { return }
            changes(workingTree: true)
        }
        composer.toolMenu = { [weak self] in self?.tools() ?? [] }
        timeline.scrollView.panGestureRecognizer.addTarget(self, action: #selector(reading(_:)))
        timeline.onReadingStopped = { [weak self] in
            guard let self else { return }
            workspace?.saveReadingPosition(of: self)
        }
        timeline.onLoadEarlier = { [weak self] in self?.loadEarlier($0) }
        timeline.senderTitle = { [weak self] in self?.senderTitle($0) }
        timeline.onOpenSender = { [weak self] in self?.openSender($0) }
        timeline.forkAction = { [weak self] in self?.forkAction($0) }
        timeline.findEntry = { [weak self] query in
            guard let self, let id = threadID, !showingCache else { return nil }
            let result = try await rpc.call("orchestration.searchThread", [
                "threadId": .string(id), "query": .string(String(query.prefix(200))), "theme": "dark"
            ])
            return result["match"]["entryId"].string
        }
        timeline.onOpenURL = { [weak self] in self?.openURL($0) }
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
        timeline.showInPane = { [weak self] detail in self?.showInPane(detail) == true }
        timeline.onOpenAttachment = { [weak self] item, siblings in
            guard let self else { return }
            RichToolOutput.present(item, siblings: siblings, rpc: rpc, environment: environment, machine: machineName,
                                   from: navigationController?.topViewController ?? self, conversation: outputConversation)
        }
        timeline.onSelectItem = { [weak self] item in
            if item.raw["type"] == "proposed_plan", let id = item.raw["planId"].string { self?.prompts.presentPlan(id) }
            else if item.raw["type"] == "subagent" { self?.agents.open(item) }
            else { self?.prompts.presentRequest(item) }
        }
        agents.configure(rpc: rpc, host: self) { [weak workspace] id in workspace?.openThread(id, linked: true) }
        prompts.workspace = data
        prompts.onOpenURL = { [weak self] in self?.openURL($0) }
        prompts.onOpenThread = { [weak workspace] host, id in workspace?.openThread(id, environmentID: host, linked: true) }
        prompts.commands = commands
        if environment.permissions.contains("filesystem:write") {
            prompts.writableWorkspace = { [weak self] in self?.cwd }
        }
        prompts.canOperate = canOperate
        guard canWrite else { return }
        timeline.canRewind = { [weak self] item in
            guard let self, !showingCache, workspace?.connected == true else { return false }
            return rewind.canRewind(item, detail: detail, catalog: workspace?.catalog)
        }
        timeline.onRewind = { [weak self] item in
            guard let self else { return }
            rewind.present(item, detail: detail, catalog: workspace?.catalog, from: self)
        }
        timeline.onQuote = { [weak self] in self?.composer.insertQuote($0) }
        composer.onOpenAttachment = { [weak self] item, siblings in
            guard let self else { return }
            AttachmentPreview.present(item, siblings: siblings, rpc: rpc, machine: machineName, from: self)
        }
        prompts.onRedirectChange = { [weak self] in self?.refreshComposer() }
        timeline.onRetry = { [weak self] item in
            guard let self, let previous = detail?.items.last(where: { $0.kind == .user && $0.runId == item.runId }) else { return }
            insert(previous.text)
        }
        prompts.upload = { [rpc] in try await ComposerAttachment.upload($0, rpc: rpc) }
        prompts.onImplementPlan = { [weak self] threadID, planID, text in
            guard let self, let thread, thread.id == threadID else { throw WorkspaceError.unavailable }
            guard let selection = composer.selection else { throw WorkspaceError.noModel }
            try await commands.implementPlan(thread: thread, planID: planID, text: text, selection: selection)
            composer.setInteractionMode("default")
            timeline.followAfterSend()
        }
        composer.onUsage = { [weak self] in
            guard let self, let workspace else { return }
            workspace.showInspector(ServerSettingsViewController(rpc: rpc, environment: environment), from: self)
        }
        composer.onSideChat = { [weak self] submission in
            guard let self, let threadID else { throw WorkspaceError.unavailable }
            try await startSideChat(from: threadID, submission: submission)
        }
        composer.onInterrupt = { [weak self] in
            guard let self, let threadID else { throw WorkspaceError.unavailable }
            try await commands.stop(threadID: threadID)
        }
        composer.onSubmit = { [weak self] submission in
            guard let self else { throw WorkspaceError.unavailable }
            try await send(submission)
        }
    }

    private func send(_ submission: DraftSubmission) async throws {
        guard canCompose, canOperate else { throw WorkspaceError.readOnly }
        let attempt: PendingSend
        let created: ThreadSummary?
        if let pending = composer.pendingSend,
           try await pending.wasAccepted(detail: detail, call: { [rpc] in try await rpc.call($0, $1) }) {
            attempt = pending
            created = thread == nil ? try await data.lookupThread(pending.threadID) : nil
        } else {
            let message = submission.message
            if try await prompts.handleApprovalBeforeSend(text: submission.text, hasAttachments: !message.attachments.isEmpty) {
                try composer.acknowledge(message)
                return
            }
            let uploads = try await composer.upload(message.attachments)
            let target: JSON? = thread == nil
                ? try await commands.launchWorkspace(submission.workspace, project: project, catalog: workspace?.catalog,
                                                     permissions: environment.permissions)
                : nil
            guard canCompose, canOperate else { throw WorkspaceError.readOnly }
            guard selectedWorkspace == submission.workspace else {
                throw ComposerProblem("The workspace changed. Check it before sending.")
            }
            // A reopened composer owns the saved draft and can reconcile any earlier attempt.
            if workspace?.hasReplacement(for: self) == true { throw CancellationError() }
            attempt = try composer.beginSend(message, threadID: threadID, workspace: target)
            if let thread {
                try await commands.send(thread: thread, text: submission.text, selection: submission.selection,
                    attachments: uploads, delivery: submission.delivery, freshContext: message.freshContext, messageID: attempt.messageID)
                created = nil
            } else if let target {
                updateWorkspaceTitle()
                let id = try await commands.launch(projectID: project.id, text: submission.text, selection: submission.selection,
                    attachments: uploads, workspace: target, threadID: attempt.threadID, messageID: attempt.messageID,
                    generateTitle: submission.selection.instanceId != "devReplay")
                var summary = ThreadSummary(id: id, projectId: project.id, title: String(submission.text.prefix(70)))
                summary.modelSelection = submission.selection.modelSelection
                summary.runtimeMode = submission.selection.runtimeMode
                summary.interactionMode = submission.selection.interactionMode
                summary.branch = target["branch"].string
                summary.worktreePath = target["worktreePath"].string
                summary.isRunning = true
                created = summary
            } else { throw WorkspaceError.unavailable }
        }
        if workspace?.hasReplacement(for: self, sentTo: attempt.threadID) == true { return }
        try composer.acknowledge(attempt.message)
        if let created {
            guard selectedWorkspace == attempt.workspace else {
                throw ComposerProblem("The previous message was sent. Check the new workspace before sending again.")
            }
            thread = created
            composer.promoteDraft(to: draftID)
            linkReviewAfterSend(attempt.message.text)
            workspace?.selectCreated(created.id, from: self)
            updateHeading()
            refreshComposer()
            if viewIfLoaded?.window != nil { subscribeIfNeeded() }
            markVisited()
        }
        timeline.followAfterSend()
    }

    private var outputConversation: OutputConversation? {
        guard let id = threadID, canCompose, canOperate, thread?.archivedAt == nil else { return nil }
        return OutputConversation(threadID: id) { [weak self] text in
            guard let self, workspace?.chat === self || workspace?.sideChat === self, canCompose, canOperate,
                  let thread, thread.id == id, thread.archivedAt == nil else { throw WorkspaceError.readOnly }
            guard let selection = composer.selection else { throw WorkspaceError.noModel }
            try await commands.send(thread: thread, text: text, selection: selection, delivery: .queue)
            timeline.followAfterSend()
        }
    }

    private func markVisited() {
        guard canWrite, !showingCache, let threadID, viewIfLoaded?.window != nil else { return }
        Task { [commands] in try? await commands.visit(threadID: threadID) }
    }

    private func subscribeIfNeeded() {
        guard let id = threadID, subscription == nil else { return }
        streamError = nil
        updateBanner()
        subscription = Task { [weak self, data] in
            do {
                for try await next in await data.thread(id) {
                    guard !Task.isCancelled, let self, threadID == id else { return }
                    apply(next)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.streamError = error.localizedDescription
                self?.updateBanner()
            }
        }
    }

    func retryIfNeeded() {
        guard streamError != nil else { return }
        stop()
        subscribeIfNeeded()
    }

    private func apply(_ next: ThreadDetail) {
        let old = detail
        let wasWritable = canCompose
        detail = next
        thread = next.thread
        if old?.isCached != next.isCached { updateBanner() }
        let runningChanged = old?.thread.isRunning != next.thread.isRunning
        if runningChanged || old?.thread.title != next.thread.title || old?.thread.branch != next.thread.branch {
            updateHeading()
        }
        if wasWritable != canCompose || runningChanged || old?.supportsSteer != next.supportsSteer || old?.isCached != next.isCached ||
            old?.thread.modelSelection != next.thread.modelSelection || old?.thread.runtimeMode != next.thread.runtimeMode ||
            old?.thread.interactionMode != next.thread.interactionMode || old?.thread.archivedAt != next.thread.archivedAt ||
            old?.thread.worktreePath != next.thread.worktreePath {
            refreshComposer()
        } else {
            agents.update(detail: next, canOperate: canOperate, catalog: workspace?.catalog)
        }
        if old?.isCached == true || (old?.thread.isRunning == true && !next.thread.isRunning) { markVisited() }
        if wasWritable != canCompose || old?.isCached != next.isCached || old?.supportsSteer != next.supportsSteer ||
            old?.queuedRuns != next.queuedRuns || old?.queuedItems != next.queuedItems || old?.thread.activeRunId != next.thread.activeRunId {
            updateQueue(queue, detail: next)
        }
        if old?.thread.worktreePath != next.thread.worktreePath { git?.update(cwd: cwd) }
        if runningChanged { git?.isRunning = next.thread.isRunning }
        if old?.checkpoints != next.checkpoints { git?.update(checkpoints: next.checkpoints) }
        settings?.update(next.thread, sequence: next.sequence)
        guest.display(next.thread)
        goal.update()
        prompts.display(next)
        if old?.items.isEmpty != next.items.isEmpty { updateEmptyState() }
        timeline.cwd = cwd
        timeline.display(next, loading: loadingHistory)
        revealSearchIfReady()
    }

    private func loadEarlier(_ request: TimelineRequest) {
        guard history == nil, let id = threadID, let detail, !showingCache else { return }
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
                if !Task.isCancelled { self?.reportFailure(error) }
            }
            guard !Task.isCancelled, let self else { return }
            history = nil
            loadingHistory = nil
            if let latest = self.detail { timeline.display(latest) }
        }
        timeline.display(detail, loading: request)
    }

    func showInPane(_ detail: ChatOutput) -> Bool {
        guard let workspace, workspace.isPaired, let navigationController,
              navigationController.topViewController === self, presentedViewController == nil else { return false }
        workspace.used(self)
        detail.onRead = { [weak self] in
            if let self { self.workspace?.reading(self) }
        }
        navigationController.pushViewController(detail, animated: true)
        workspace.updatePairIndicators()
        return true
    }

    func headingSubtitle(machine: String?, status: String?) -> String {
        [machine, status, project.title, thread?.branch].compactMap { $0 }.joined(separator: " · ")
    }

    private func updateEmptyState() {
        empty.isHidden = bannerMessage != nil || thread == nil || detail?.items.isEmpty == false
        guard !empty.isHidden else { return }
        if let detail {
            empty.text = detail.thread.isRunning ? String(localized: "Working…") : String(localized: "No messages yet")
        } else {
            empty.text = String(localized: "Loading thread…")
        }
    }

    func updateHeading() {
        workspace?.updatePairIndicators()
        let title = thread?.title ?? String(localized: "New thread")
        let machines = workspace?.sessions?.machines.map(\.environment) ?? []
        let host = machines.count > 1 ? MachineInbox.name(environment, among: machines) : nil
        composer.destination = host
        // Find hides the controls, including the connection banner.
        let status: String?
        if let bannerMessage {
            status = finding ? bannerMessage : nil
        } else if !prompts.isHidden {
            status = String(localized: "Needs attention")
        } else {
            status = thread?.isRunning == true ? String(localized: "Working") : nil
        }
        let subtitle = headingSubtitle(machine: host, status: status)
        updateEmptyState()
        // A custom title button makes UIKit lay out the navigation bar indefinitely
        // when the Duo moves the buttons between the side and the top.
        if #available(iOS 26, *) {
            navigationItem.title = title
            navigationItem.setMachineSubtitle(host, in: subtitle)
            if navigationItem.titleMenuProvider == nil {
                navigationItem.titleMenuProvider = { [weak self] _ in
                    guard let self else { return nil }
                    var items: [UIMenuElement] = thread == nil ? [] : [
                        UIAction(title: String(localized: "Your messages"), image: UIImage(systemName: "list.bullet")) { [weak self] _ in
                            self?.timeline.showMessageIndex()
                        },
                        UIAction(title: String(localized: "Find in thread"), image: UIImage(systemName: "text.magnifyingglass")) { [weak self] _ in
                            self?.timeline.findInThread()
                        }
                    ]
                    // On Duo the system can move the main chat's buttons off
                    // the bar when a second stack takes the trailing column.
                    if let close = workspace?.closePairAction() { items.append(close) }
                    if let menu = toolsMenu() { items.append(menu) }
                    items.append(UIMenu(title: String(localized: "Thread actions"), image: UIImage(systemName: "ellipsis"), children: actions()))
                    return UIMenu(title: navigationItem.title ?? "", children: items)
                }
            }
            return
        }
        var config = UIButton.Configuration.plain()
        config.contentInsets = .init(top: 4, leading: 0, bottom: 4, trailing: 0)
        config.titleAlignment = .center
        config.titleLineBreakMode = .byTruncatingTail
        config.subtitleLineBreakMode = .byTruncatingTail
        config.attributedTitle = AttributedString(title, attributes: AttributeContainer()
            .font(UIFont.preferredFont(forTextStyle: .headline)).foregroundColor(UIColor.label))
        config.attributedSubtitle = AttributedString(subtitle, attributes: AttributeContainer()
            .font(UIFont.preferredFont(forTextStyle: .caption1)).foregroundColor(UIColor.secondaryLabel))
        heading.configuration = config
        // The navigation bar can keep the narrow draft title's frame after the first send.
        heading.sizeToFit()
        navigationController?.navigationBar.setNeedsLayout()
        heading.isUserInteractionEnabled = thread != nil
        heading.accessibilityTraits = thread == nil ? .header : [.button, .header]
        heading.accessibilityLabel = [title, subtitle].joined(separator: ", ")
        heading.accessibilityHint = thread == nil ? nil : String(localized: "Your messages")
    }

    var showingCache: Bool { detail?.isCached == true || workspace?.showingCache == true }

    @objc private func reading(_ gesture: UIPanGestureRecognizer) {
        if gesture.state == .began { workspace?.reading(self) }
    }

    private var canReviewChanges: Bool {
        threadID != nil && environment.permissions.contains("filesystem:read")
            && workspace?.availableActions(for: self).contains(.changes) == true
    }

    func updateProject(_ value: Project) {
        guard project != value else { return }
        project = value
        updateHeading()
        refreshComposer()
    }

    func setConnectionMessage(_ message: String?) {
        connectionMessage = message
        guard isViewLoaded else { return }
        updateBanner()
        refreshComposer()
    }

    private var bannerMessage: String? {
        streamError ?? connectionMessage ?? (showingCache ? String(localized: "Showing saved messages") : nil)
    }

    private func updateBanner() {
        goal.update()
        toolsButton.isEnabled = !showingCache
        let message = bannerMessage
        guard (banner.isHidden ? nil : banner.configuration?.title) != message else { return }
        banner.isHidden = message == nil
        updateHeading()
        guard let message else { return }
        var config = UIButton.Configuration.plain()
        config.title = message
        config.image = UIImage(systemName: "arrow.clockwise")
        config.imagePadding = 8
        config.titleLineBreakMode = .byTruncatingTail
        config.baseForegroundColor = .systemOrange
        banner.configuration = config
        banner.accessibilityHint = String(localized: "Retry connection")
    }

    private func placeJumpButton() {
        timeline.hostJump(in: canCompose && !finding ? composer.tools : nil)
    }

    func refreshComposer() {
        guard isViewLoaded else { return }
        composer.canReviewChanges = canReviewChanges
        agents.update(detail: detail, canOperate: canOperate, catalog: workspace?.catalog)
        prompts.canOperate = canOperate
        composer.view.isHidden = !canCompose
        placeJumpButton()
        let catalog = workspace?.catalog?.forProject(project)
        goal.catalog = catalog
        let choice = catalog?.selection(modelSelection: thread?.modelSelection,
                                        runtimeMode: thread?.runtimeMode, interactionMode: thread?.interactionMode)
        composer.threadID = threadID
        composer.cwd = cwd
        timeline.cwd = cwd
        composer.update(catalog: catalog, selection: choice, isRunning: thread?.isRunning == true,
                        canSend: canCompose && canOperate && thread?.archivedAt == nil && (thread == nil || detail != nil),
                        supportsSteer: detail?.supportsSteer, redirectingApproval: prompts.redirectingApproval)
        updateWorkspaceTitle()
    }

    private func updateWorkspaceTitle() {
        fileRecovery.update()
        start.isHidden = thread != nil || !canWrite || project.isScratch(root: workspace?.catalog?.scratchWorkspaceRoot)
        guard !start.isHidden else { return }
        let useWorktree = workspace?.catalog?.prefersWorktree(for: project) == true
        var config = UIButton.Configuration.plain()
        config.title = selectedWorkspace.map(NewWorkspacePicker.title(for:)) ?? (useWorktree ? String(localized: "New worktree") : String(localized: "Current checkout"))
        config.image = UIImage(systemName: "folder")
        config.imagePadding = 6
        config.baseForegroundColor = .secondaryLabel
        start.configuration = config
    }

    func chooseWorkspace() {
        let useWorktree = workspace?.catalog?.prefersWorktree(for: project) == true
        let selection: JSON = selectedWorkspace ?? ["type": useWorktree ? "worktree" : "root"]
        let picker = NewWorkspacePicker(rpc: rpc, project: project, selection: selection) { [weak self] in
            self?.selectedWorkspace = $0
        }
        present(UINavigationController(rootViewController: picker), animated: true)
    }
}
