import UIKit

// Keep the stacks for one conversation. Only the selected stack is attached,
// so terminal, browser and Git subscriptions follow normal appearance events.
final class ThreadTools: WorkspaceColumn, UINavigationControllerDelegate {
    private static let tools: [WorkspaceAction] = [.files, .changes, .terminal, .browser, .devices]
    private weak var workspace: WorkspaceController?
    weak var source: ChatController?
    private var saved: [WorkspaceAction: [UIViewController]] = [:]
    private var selected: WorkspaceAction?
    private var context: Context?
    private var buttons: [UIBarButtonItem] = []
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
        for name in [UITextView.textDidBeginEditingNotification, UITextField.textDidBeginEditingNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(beganTyping(_:)), name: name, object: nil)
        }
    }

    @objc private func beganTyping(_ notification: Notification) {
        guard let input = notification.object as? UIView, input.isDescendant(of: view) else { return }
        workspace?.editingTool(self, input: input)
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
        if let root = next.first { configureNavigation(root) }
        updateButtons()
        setViewControllers(next, animated: false)
        updateToolbar(next.last)
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        if parent != nil, selected != nil { placeButtons() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if selected != nil { updateToolbar(topViewController) }
        updateReturnButton()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let file = topViewController, file is SourceFileViewController || file is FileComparisonViewController,
              let window = view.window, let close = file.navigationItem.leftBarButtonItem,
              close.accessibilityIdentifier == "tools.close" else { return }
        // Keep Close in the filename menu when Back already takes a slot.
        // In a pair the other pane also has a named return button.
        let narrow = view.bounds.width < 560 || window.traitCollection.horizontalSizeClass == .compact || parent is PairedToolPage
        let compact = narrow && viewControllers.count > 1 && file.navigationItem.titleMenuProvider != nil
        if close.isHidden != compact { close.isHidden = compact }
    }

    func updateButtons() {
        let available = workspace?.availableActions(for: source ?? workspace?.commandChat) ?? []
        buttons = []
        for action in Self.tools where available.contains(action) || action == selected {
            let label = action.label
            let button = UIBarButtonItem(primaryAction: UIAction(title: label.title, image: UIImage(systemName: label.symbol)) { [weak self] _ in
                self?.run(action)
            })
            button.accessibilityLabel = label.title
            button.accessibilityIdentifier = "tools." + action.rawValue
            button.tintColor = action == selected ? .systemBlue : .label
            button.isSelected = action == selected
            if !buttons.isEmpty { buttons.append(.flexibleSpace()) }
            buttons.append(button)
        }
        placeButtons()
    }

    private func placeButtons() {
        (parent as? ToolPane)?.showSwitcher(buttons)
        updateToolbar(topViewController)
    }

    private func updateToolbar(_ page: UIViewController?) {
        let items = parent is ToolPane || presentingViewController == nil ? [] : buttons
        page?.toolbarItems = items
        setToolbarHidden(items.count < 2, animated: false)
        if !isToolbarHidden, let table = page as? UITableViewController {
            table.tableView.prepareForFloatingToolbar()
        }
    }

    func machineName(for environment: SavedEnvironment) -> String {
        MachineInbox.name(environment, among: workspace?.sessions?.machines.map(\.environment) ?? [])
    }

    func placeSheet(_ page: UIViewController) {
        guard let workspace else { return }
        workspace.placeSheet(page, leading: source.map(workspace.toolsUseLeadingColumn) ?? false)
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
        let action = UIAction(title: String(localized: "Close"), image: UIImage(systemName: "bubble.left.and.bubble.right")) {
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
        updateReturnButton(viewController)
        // Reviews, Usage and other standalone inspectors own their toolbar.
        if selected != nil { updateToolbar(viewController) }
    }

    func updateReturnButton(_ page: UIViewController? = nil) {
        guard let close = (page ?? topViewController)?.navigationItem.leftBarButtonItem,
              close.accessibilityIdentifier == "tools.close" else { return }
        let destination = source.flatMap { workspace?.toolDestination(for: $0) }
        let label = destination.map { String(localized: "Return to \($0.detail)") } ?? String(localized: "Close")
        guard close.accessibilityLabel != label else { return }
        close.accessibilityLabel = label
        if #available(iOS 26, *) {
            close.badge = destination?.badge.map {
                var badge = UIBarButtonItem.Badge.string($0)
                badge.backgroundColor = destination?.color
                badge.foregroundColor = .black
                return badge
            }
        }
    }

    func navigationController(_ navigationController: UINavigationController, didShow viewController: UIViewController, animated: Bool) {
        workspace?.updatePairIndicators()
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: self)
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        saved.removeAll()
    }

    override var keyCommands: [UIKeyCommand]? {
        guard presentedViewController == nil else { return nil }
        var keys = [UIKeyCommand(title: String(localized: "Close"), action: #selector(close), input: "w", modifierFlags: .command)]
        let available = workspace?.availableActions(for: source ?? workspace?.commandChat) ?? []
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
