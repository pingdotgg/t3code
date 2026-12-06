import UIKit

// Keep the stacks for one conversation. Only the selected stack is attached,
// so terminal, browser and Git subscriptions follow normal appearance events.
final class ThreadTools: WorkspaceColumn, UINavigationControllerDelegate {
    private static let tools: [WorkspaceAction] = [.files, .changes, .terminal, .browser, .devices]
    private weak var workspace: WorkspaceController?
    weak var source: ChatController?
    private var saved: [WorkspaceAction: [UIViewController]] = [:]
    var showingFiles: Bool { selected == .files && parent is ToolPane }
    private(set) var selected: WorkspaceAction?
    private var context: Context?
    private(set) var isVisible = false

    struct Context: Equatable {
        let thread: String?
        let directory: String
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
            if let page = tools.topViewController { tools.updateMachineSubtitle(page) }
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

    func select(_ action: WorkspaceAction, context: Context, replacing: Bool, preserveStack: Bool = false,
                make: () -> UIViewController) {
        if self.context != context {
            saved.removeAll()
            selected = nil
            self.context = context
        }
        if selected == action && !replacing {
            if !preserveStack, viewIfLoaded?.window != nil { popToRootViewController(animated: true) }
            return
        }
        if let selected, selected != action { saved[selected] = viewControllers }
        let previous = saved.removeValue(forKey: action)
        let next: [UIViewController]
        if let previous, !replacing {
            next = previous
        } else {
            let root = make()
            next = (root as? FilesViewController)?.initialStack() ?? [root]
        }
        selected = action
        source?.viewIfLoaded?.setNeedsLayout()
        if let root = next.first { configureNavigation(root) }
        updateButtons()
        setViewControllers(next, animated: false)
    }

    func resumeEditor(path: String, from chat: ChatController) -> Bool {
        guard source === chat, let workspace, workspace.chat === chat,
              context == Context(thread: chat.threadID, directory: chat.cwd) else { return false }
        // Files and Changes can both own an editor. Reopening the draft loses its Undo stack.
        for action in Self.tools {
            let stack = action == selected ? viewControllers : saved[action] ?? []
            guard let editor = stack.compactMap({ $0 as? SourceFileViewController })
                .first(where: { $0.resumeIfEditing(path: path, cwd: chat.cwd) }) else { continue }
            workspace.showTool(action, from: chat, preserveStack: true) { editor }
            popToViewController(editor, animated: false)
            return true
        }
        return false
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        updateButtons()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let file = topViewController, file is SourceFileViewController || file is FileComparisonViewController,
              let window = view.window, let close = file.navigationItem.leftBarButtonItem,
              close.accessibilityIdentifier == "tools.close" else { return }
        // Keep Close in the filename menu when Back already takes a slot.
        let narrow = view.bounds.width < 560 || window.traitCollection.horizontalSizeClass == .compact
        let compact = narrow && viewControllers.count > 1 && file.navigationItem.titleMenuProvider != nil
        if close.isHidden != compact { close.isHidden = compact }
    }

    func updateButtons() {
        guard let pane = parent as? ToolPane else { return }
        let available = workspace?.availableActions(for: source) ?? []
        let actions = Self.tools.filter { available.contains($0) || $0 == selected }
        pane.showSwitcher(actions, selected: selected) { [weak self] action in self?.run(action) }
    }

    func machineName(for environment: SavedEnvironment) -> String {
        MachineInbox.name(environment, among: workspace?.sessions?.machines.map(\.environment) ?? [])
    }

    func placeSheet(_ page: UIViewController) {
        workspace?.placeSheet(page, leading: false)
    }

    private func updateMachineSubtitle(_ page: UIViewController) {
        if #available(iOS 26, *), let workspace {
            let machine = machineName(for: workspace.environment)
            let folder = (page as? SourceFileViewController)?.folderName
            page.navigationItem.setMachineSubtitle(machine, in: folder.map { "\(machine) · \($0)" } ?? machine)
        }
    }

    private func configureNavigation(_ page: UIViewController) {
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
        guard item.leftBarButtonItem?.accessibilityIdentifier != "tools.close" else { return }
        let action = UIAction(title: String(localized: "Close"), image: UIImage(systemName: "xmark")) {
            [weak self] _ in self?.close()
        }
        let close = UIBarButtonItem(primaryAction: action)
        close.accessibilityLabel = action.title
        close.accessibilityIdentifier = "tools.close"
        item.leftItemsSupplementBackButton = true
        item.leftBarButtonItems = [close] + (item.leftBarButtonItems ?? [])
    }

    func navigationController(_ navigationController: UINavigationController, willShow viewController: UIViewController, animated: Bool) {
        configureNavigation(viewController)
    }

    func navigationController(_ navigationController: UINavigationController, didShow viewController: UIViewController, animated: Bool) {
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: self)
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        saved.removeAll()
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
