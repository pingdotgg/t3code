import UIKit

extension ChatController {
    // A move can reach the conversation before the new project reaches the inbox.
    var checkoutProject: String? {
        guard thread == nil || thread?.projectId == project.id, !project.title.isEmpty else { return nil }
        return project.title
    }

    var checkoutLabel: String {
        let name = checkoutProject ?? CheckoutPath.folderName(cwd)
        let branch = thread?.branch ?? composer.selectedWorkspace?["branch"].string
        return visibleApprovalText([machineName, name, branch].compactMap { $0 }.joined(separator: " · "))
    }
}

// Keep the stacks for one conversation. Only the selected stack is attached,
// so terminal, browser and Git subscriptions follow normal appearance events.
final class ThreadTools: WorkspaceColumn, UINavigationControllerDelegate {
    private static let tools: [WorkspaceAction] = [.files, .changes, .terminal, .browser, .devices, .output]
    private weak var workspace: WorkspaceController?
    weak var source: ChatController?
    private var saved: [WorkspaceAction: [UIViewController]] = [:]
    var activeTool: WorkspaceAction? { parent is ToolPane ? selected : nil }
    private(set) var selected: WorkspaceAction?
    private(set) var availableTools: [WorkspaceAction] = []
    private(set) var context: Context?
    private(set) var isVisible = false
    let recentID = UUID()
    var reopenOnReturn = false
    var returnToComposer = false

    var git: GitViewController? {
        stack(.changes).first as? GitViewController
    }

    func refreshAgentActivity() {
        (topViewController as? SourceFileViewController)?.refreshAgentActivity()
        (topViewController as? GitViewController)?.refreshAgentActivity()
    }

    var output: TimelineToolController? {
        stack(.output).first as? TimelineToolController
    }

    var allowsLocalPreview: Bool {
        guard let chat = activeSource, let workspace = chat.workspace else { return false }
        return workspace.catalogReady && workspace.catalog?.previewTunnelEnabled == true &&
            chat.environment.permissions.contains("terminal:operate") &&
            context == Context(target: .init(chat), directory: chat.cwd)
    }

    var localPreview: LocalPreviewViewController? {
        stack(.browser).last as? LocalPreviewViewController
    }

    var isReviewingCommand: Bool {
        terminal?.isReviewingCommand == true
    }

    var terminal: TerminalViewController? { stack(.terminal).first as? TerminalViewController }

    func followFile(_ path: String, line: Int?, column: DiagnosticColumn?, from chat: ChatController) -> Bool {
        guard source === chat, let workspace, workspace.chat === chat,
              context == Context(target: .init(chat), directory: chat.cwd),
              let reader = stack(.files).last as? SourceFileViewController,
              reader.follow(path, line: line, column: column,
                            in: WorkspaceFiles(rpc: chat.rpc, environment: chat.environment, cwd: chat.cwd)) else { return false }
        workspace.showTool(.files, from: chat) { reader }
        return true
    }

    // A returning thread can attach these tools to a new chat controller.
    var activeSource: ChatController? {
        guard let source, source.threadTools === self, workspace?.chat === source,
              workspace?.ownsInspector(self) == true else { return nil }
        return source
    }

    struct Context: Equatable {
        let target: RecentChatID.Target
        let directory: String

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.target == rhs.target && lhs.directory.utf8.elementsEqual(rhs.directory.utf8)
        }
    }

    init(workspace: WorkspaceController) {
        self.workspace = workspace
        super.init(nibName: nil, bundle: nil)
        delegate = self
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (tools: ThreadTools, _) in
            tools.refreshLocation()
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        isVisible = true
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: self)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        isVisible = false
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: self)
    }

    func promote(from draft: ChatController) {
        guard source === draft, let thread = draft.thread, thread.projectId == draft.project.id,
              case .draft(let key) = context?.target else { return }
        promote(draftID: key, to: thread, directory: draft.cwd)
    }

    func promote(draftID: String, to thread: ThreadSummary, directory: String) {
        guard context == Context(target: .draft(draftID), directory: directory) else { return }
        context = Context(target: .thread(thread.id), directory: directory)
        git?.promote(to: thread)
        updateButtons()
    }

    func select(_ action: WorkspaceAction, context: Context, replacing: Bool, make: () -> UIViewController) {
        if self.context != context {
            saved.removeAll()
            selected = nil
            self.context = context
        }
        if selected == action && !replacing { return }
        if let selected, selected != action {
            (topViewController as? SourceFileViewController)?.rememberEditorFocus()
            saved[selected] = viewControllers
        }
        let previous = selected == action ? viewControllers : saved.removeValue(forKey: action)
        let next: [UIViewController]
        if let previous, !replacing {
            next = previous
        } else {
            let root = make()
            let opened = (root as? FilesViewController)?.initialStack() ?? [root]
            if action == .files, let previous,
               let editor = previous.lastIndex(where: { ($0 as? SourceFileViewController)?.editingFileID != nil }) {
                // Keep Back available to the last editor and its comparison. Replace later readers.
                let end = Self.endOfVisit(in: previous, startingAt: editor)
                next = Array(previous[..<end]) + (opened.count > 1 ? Array(opened.dropFirst()) : opened)
            } else {
                next = opened
            }
        }
        selected = action
        source?.viewIfLoaded?.setNeedsLayout()
        if let root = next.first { configureNavigation(root, root: true) }
        setViewControllers(next, animated: false)
        updateButtons()
    }

    private func stack(_ action: WorkspaceAction) -> [UIViewController] {
        action == selected ? viewControllers : saved[action] ?? []
    }

    var draftFile: SourceFileViewController? {
        let actions: [WorkspaceAction] = selected == .changes ? [.changes, .files] : [.files, .changes]
        for action in actions {
            for case let file as SourceFileViewController in stack(action).reversed() where file.hasFileDraft {
                return file
            }
        }
        return nil
    }

    private static func startsVisit(_ page: UIViewController) -> Bool {
        page is FilesViewController || (page as? SourceFileViewController)?.startsFileVisit == true
    }

    private static func endOfVisit(in pages: [UIViewController], startingAt start: Int) -> Int {
        pages[(start + 1)...].firstIndex { startsVisit($0) } ?? pages.endIndex
    }

    var visibleEditorID: String? {
        guard isVisible, viewIfLoaded?.window != nil else { return nil }
        let page = viewControllers.last { Self.startsVisit($0) }
        return (page as? SourceFileViewController)?.editingFileID
    }

    // Move the editor together with its comparison, confirmation and preview pages.
    // Their actions still refer to the same editor, including its selection and Undo.
    private func takeEditor(_ editor: SourceFileViewController, from owner: ThreadTools, action: WorkspaceAction,
                            replacingReader: Bool) -> Bool {
        let sameStack = owner === self && selected == action
        var pages = owner.stack(action)
        if sameStack && replacingReader { pages.removeLast() }
        guard let start = pages.firstIndex(of: editor) else { return false }
        let end = Self.endOfVisit(in: pages, startingAt: start)
        if sameStack, !replacingReader, end == pages.endIndex { return true }
        let moving = Array(pages[start..<end])
        pages.removeSubrange(start..<end)
        if sameStack {
            setViewControllers(pages + moving, animated: false)
        } else {
            guard !pages.isEmpty else { return false }
            if owner.selected == action { owner.setViewControllers(pages, animated: false) }
            else { owner.saved[action] = pages }
            setViewControllers(Array(viewControllers.dropLast()) + moving, animated: false)
        }
        return true
    }

    func resume(_ editor: SourceFileViewController, replacing reader: SourceFileViewController) -> Bool {
        guard let workspace, let chat = activeSource, context?.directory.utf8.elementsEqual(chat.cwd.utf8) == true,
              topViewController === reader, reader.viewIfLoaded?.window != nil, presentedViewController == nil else { return false }
        for owner in workspace.retainedTools where owner === self || owner.viewIfLoaded?.window == nil {
            guard owner.presentedViewController == nil, let directory = owner.context?.directory,
                  context?.directory.utf8.elementsEqual(directory.utf8) == true else { continue }
            for action in [WorkspaceAction.files, .changes] where owner.stack(action).contains(editor) {
                return takeEditor(editor, from: owner, action: action, replacingReader: true)
            }
        }
        return false
    }

    func tool(containing editor: SourceFileViewController) -> WorkspaceAction? {
        Self.tools.first { stack($0).contains(editor) }
    }

    func revealEditor(_ editor: SourceFileViewController, from chat: ChatController) -> Bool {
        guard source === chat, let workspace, workspace.chat === chat,
              context == Context(target: .init(chat), directory: chat.cwd),
              let action = tool(containing: editor) else { return false }
        workspace.showTool(action, from: chat) { editor }
        return takeEditor(editor, from: self, action: action, replacingReader: false)
    }

    func resumeEditor(path: String, from chat: ChatController) -> Bool {
        guard source === chat, let workspace, workspace.chat === chat,
              context == Context(target: .init(chat), directory: chat.cwd) else { return false }
        // Files and Changes can both own an editor. Reopening the draft loses its Undo stack.
        for action in Self.tools {
            guard let editor = stack(action).compactMap({ $0 as? SourceFileViewController })
                .first(where: { $0.resumeIfEditing(path: path, cwd: chat.cwd) }) else { continue }
            return revealEditor(editor, from: chat)
        }
        return false
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        updateButtons()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        #if canImport(UIKit, _version: 9127.1.13)
        // A menu attached to a leading title opens over Duo's hinge.
        if #available(iOS 27.2, *), workspace?.hasHinge == true, let item = topViewController?.navigationItem,
           item.titleMenuProvider != nil, item.titleAlignment != .center {
            item.titleAlignment = .center
        }
        #endif
        updateCloseButton()
    }

    func updateCloseButton() {
        guard let page = topViewController,
              page is SourceFileViewController || page is FileComparisonViewController || page is GitDiffViewController,
              let window = viewIfLoaded?.window, let close = page.navigationItem.leftBarButtonItem,
              close.accessibilityIdentifier == "tools.close" else { return }
        // Keep Close in the file or diff menu when Back already takes a slot.
        let narrow = view.bounds.width < 560 || window.traitCollection.horizontalSizeClass == .compact
        let hasMenu = page is SourceFileViewController || page.navigationItem.titleMenuProvider != nil
            || (page is GitDiffViewController && page.navigationItem.rightBarButtonItem?.menu != nil)
        let compact = narrow && viewControllers.count > 1 && hasMenu
        if close.isHidden != compact { close.isHidden = compact }
    }

    func updateButtons() {
        guard let pane = parent as? ToolPane else { return }
        let available = workspace?.availableActions(for: source) ?? []
        let next = Self.tools.filter { available.contains($0) }
        if next != availableTools {
            availableTools = next
            topViewController?.viewIfLoaded?.setNeedsLayout()
        }
        let actions = Self.tools.filter { availableTools.contains($0) || $0 == selected }
        pane.showSwitcher(actions, selected: selected) { [weak self] action in self?.run(action) }
        (topViewController as? TerminalViewController)?.refreshReview()
    }

    private static func keyboardButton(_ name: String, _ image: UIImage?, _ id: String) -> UIButton {
        var config = UIButton.Configuration.plain()
        config.contentInsets = .zero
        config.image = image
        let button = UIButton(configuration: config)
        button.tintColor = .label
        button.accessibilityIdentifier = id
        button.accessibilityLabel = name
        button.largeContentTitle = name
        button.showsLargeContentViewer = true
        return button
    }

    static func keyboardShortcut(_ tool: WorkspaceAction, prefix: String, page: @escaping () -> UIViewController?) -> UIButton {
        let label = tool.label
        let button = keyboardButton(label.title, .workspaceIcon(label.symbol), prefix + "." + tool.rawValue)
        button.addAction(UIAction { _ in
            guard let page = page(), page.viewIfLoaded?.window != nil, let tools = page.navigationController as? ThreadTools,
                  tools.topViewController === page, let chat = tools.activeSource else { return }
            chat.workspace?.runTool(tool, from: chat)
        }, for: .primaryActionTriggered)
        return button
    }

    static func keyboardButtons(_ prefix: String, page: @escaping () -> UIViewController?) -> (tools: UIButton, thread: UIButton) {
        let tools = keyboardButton(String(localized: "Tools"), UIImage(systemName: "square.grid.2x2"), prefix + ".tools")
        tools.showsMenuAsPrimaryAction = true
        tools.menu = UIMenu(children: [UIDeferredMenuElement.uncached { done in
            guard let page = page(), let chat = (page.navigationController as? ThreadTools)?.activeSource else {
                done([])
                return
            }
            done(ReadAloud.controls(before: [menu(for: chat, from: page)]))
        }])
        let thread = keyboardButton(String(localized: "Thread"), UIImage(named: "t3-message-square"), prefix + ".thread")
        thread.addAction(UIAction { _ in showThread(from: page()) }, for: .primaryActionTriggered)
        return (tools, thread)
    }

    private static func showThread(from page: UIViewController?) {
        guard let page, page.viewIfLoaded?.window != nil, let tools = page.navigationController as? ThreadTools,
              tools.topViewController === page, let chat = tools.activeSource else { return }
        if let pane = tools.parent as? ToolPane, pane.showsThread {
            if let editor = page as? SourceFileViewController { editor.switchToChat() }
            else {
                page.view.endEditing(true)
                pane.showThread()
            }
        } else { chat.focusComposerIfVisible() }
    }

    static func menu(for chat: ChatController, from page: UIViewController? = nil) -> UIMenu {
        let directory = chat.cwd
        let current = chat.threadTools?.activeTool ?? chat.workspace?.hiddenTool
        let available = chat.workspace?.availableActions(for: chat) ?? []
        var actions: [UIAction] = []
        if let page, (page.navigationController?.parent as? ToolPane)?.showsThread == true {
            actions.append(UIAction(title: String(localized: "Thread"), image: UIImage(named: "t3-message-square")) {
                [weak page] _ in showThread(from: page)
            })
        }
        for tool in tools where available.contains(tool) || tool == current {
            let label = tool.label
            actions.append(UIAction(title: label.title, image: .workspaceIcon(label.symbol),
                                    state: tool == current ? .on : .off) { [weak chat] _ in
                guard let chat, let workspace = chat.workspace, workspace.chat === chat,
                      chat.cwd.utf8.elementsEqual(directory.utf8) else { return }
                if workspace.hiddenTool == tool { workspace.resumeTool() }
                else if chat.threadTools?.activeTool != tool { workspace.runTool(tool, from: chat) }
            })
        }
        return UIMenu(title: chat.checkoutLabel, options: .displayInline, children: actions)
    }

    func machineName(for environment: SavedEnvironment) -> String {
        // Settings can still cover this pane after its machine leaves the active list.
        if let workspace, workspace.environment.id == environment.id { return workspace.machineName }
        return workspace?.sessions?.machine(environment.id)?.machineName ?? environment.name
    }

    func placeSheet(_ page: UIViewController) {
        workspace?.placeSheet(page, leading: false)
    }

    func checkoutName(rpc: RPCClient, directory: String) -> String {
        guard let source, source.rpc === rpc, source.cwd.utf8.elementsEqual(directory.utf8),
              let name = source.checkoutProject else { return CheckoutPath.folderName(directory) }
        return name
    }

    func updateMachineSubtitle(_ page: UIViewController) {
        guard let workspace else { return }
        let machine = machineName(for: workspace.environment)
        let detail: String?
        switch page {
        case let review as ReviewDetailViewController:
            review.updateLocation()
            return
        case let file as SourceFileViewController:
            if #available(iOS 26, *) { file.updateFileContext(onDuo: workspace.hasHinge) }
            if workspace.hasHinge { return }
            detail = file.fileSubtitle
        case let folder as FilesViewController:
            let project = checkoutName(rpc: folder.files.rpc, directory: folder.files.cwd)
            detail = folder.watchStopped ? String(localized: "Not live") + " · " + project : project
        case let terminal as TerminalViewController:
            detail = terminal.projectTitle
            terminal.updateContext()
        case let tool as TimelineToolController: detail = tool.statusText
        case let git as GitViewController: detail = git.repositoryName
        default:
            let files = (page as? FileCopyViewController)?.files
                ?? (page as? GitReviewViewController)?.workspace
                ?? (page as? GitDiffViewController)?.workspace
                ?? (page as? GitTextReader)?.workspace
            detail = files.map { checkoutName(rpc: $0.rpc, directory: $0.cwd) }
        }
        let update = (page as? GitTextReader)?.updateNotice
        let location = [machine, update, detail].compactMap { $0 }.joined(separator: " · ")
        if let copy = page as? FileCopyViewController {
            copy.updateLocation(location)
            return
        }
        if #available(iOS 26, *) {
            page.navigationItem.setMachineSubtitle(machine, in: location)
        } else if page is TerminalViewController || page is TimelineToolController || (detail != nil && !(page is SourceFileViewController)) {
            page.navigationItem.prompt = location
        }
    }

    func refreshLocation() {
        if let page = topViewController { updateMachineSubtitle(page) }
    }

    private func configureNavigation(_ page: UIViewController, root: Bool) {
        let item = page.navigationItem
        // A floating search field can intercept taps on the tool switcher.
        item.preferredSearchBarPlacement = .stacked
        updateMachineSubtitle(page)
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            item.navigationBarMinimization.minimizationBehavior = .never
        }
        #endif
        item.backButtonDisplayMode = .minimal
        // A pushed preview or picker already has Back. A link opened directly from chat needs Close.
        if !root, page is LocalPreviewViewController || page is AssetViewer || page is ArchiveViewController || page is GitTextReader ||
            page is GitRepositoryPicker || page is FileCopyViewController || page is SettingsList || page is ReviewDetailViewController { return }
        guard item.leftBarButtonItem?.accessibilityIdentifier != "tools.close" else { return }
        let action = UIAction(title: String(localized: "Close"), image: UIImage(systemName: "xmark")) {
            [weak page] _ in (page?.navigationController as? ThreadTools)?.close()
        }
        let close = UIBarButtonItem(primaryAction: action)
        close.accessibilityLabel = action.title
        close.accessibilityIdentifier = "tools.close"
        item.leftItemsSupplementBackButton = true
        item.leftBarButtonItems = [close] + (item.leftBarButtonItems ?? [])
    }

    func navigationController(_ navigationController: UINavigationController, willShow viewController: UIViewController, animated: Bool) {
        configureNavigation(viewController, root: viewControllers.first === viewController)
    }

    func navigationController(_ navigationController: UINavigationController, didShow viewController: UIViewController, animated: Bool) {
        if activeSource != nil { workspace?.rememberTool() }
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: self)
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        saved.removeAll()
        updateButtons()
    }

    override var keyCommands: [UIKeyCommand]? {
        guard presentedViewController == nil else { return nil }
        var keys = [UIKeyCommand(title: String(localized: "Close"), action: #selector(close), input: "w", modifierFlags: .command)]
        let available = workspace?.availableActions(for: source ?? workspace?.chat) ?? []
        for action in Self.tools where available.contains(action) {
            guard let (input, modifiers) = action.shortcut else { continue }
            keys.append(UIKeyCommand(title: action.label.title, action: #selector(switchTool(_:)),
                                     input: input, modifierFlags: modifiers, propertyList: action.rawValue))
        }
        return keys
    }

    @objc private func close() {
        if let source { workspace?.closeTool(from: source) }
        else { workspace?.closeInspector() }
    }

    private func run(_ action: WorkspaceAction) {
        if let source { workspace?.runTool(action, from: source) }
        else { workspace?.run(action) }
    }

    @objc private func switchTool(_ command: UIKeyCommand) {
        guard let name = command.propertyList as? String, let action = WorkspaceAction(rawValue: name) else { return }
        run(action)
    }
}
