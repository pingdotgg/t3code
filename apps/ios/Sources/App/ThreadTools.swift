import UIKit

// Keep the stacks for one conversation. Only the selected stack is attached,
// so terminal, browser and Git subscriptions follow normal appearance events.
final class ThreadTools: WorkspaceColumn, UINavigationControllerDelegate {
    private static let tools: [WorkspaceAction] = [.files, .changes, .terminal, .browser, .devices]
    private weak var workspace: WorkspaceController?
    private var saved: [WorkspaceAction: [UIViewController]] = [:]
    private var selected: WorkspaceAction?
    private var context: Context?
    private var buttons: [UIBarButtonItem] = []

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

    func select(_ action: WorkspaceAction, context: Context, replacing: Bool, make: () -> UIViewController) {
        if self.context != context {
            saved.removeAll()
            selected = nil
            self.context = context
        }
        if selected == action && !replacing {
            if viewIfLoaded?.window != nil { popToRootViewController(animated: true) }
            return
        }
        if let selected, selected != action { saved[selected] = viewControllers }
        let previous = saved.removeValue(forKey: action)
        let next = replacing ? [make()] : previous ?? [make()]
        selected = action
        next.first?.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.workspace?.closeInspector()
        })
        updateButtons()
        setViewControllers(next, animated: false)
        updateToolbar(next.last)
    }

    func updateButtons() {
        let available = workspace?.availableActions ?? []
        buttons = []
        for action in Self.tools where available.contains(action) || action == selected {
            let label = action.label
            let button = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: label.symbol)) { [weak self] _ in
                self?.workspace?.run(action)
            })
            button.accessibilityLabel = label.title
            button.accessibilityIdentifier = "tools." + action.rawValue
            button.tintColor = action == selected ? .systemBlue : .label
            if action == selected { button.accessibilityTraits.insert(.selected) }
            button.widthAnchor.constraint(equalToConstant: 48).isActive = true
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            if !buttons.isEmpty { buttons.append(.flexibleSpace()) }
            buttons.append(UIBarButtonItem(customView: button))
        }
        updateToolbar(topViewController)
    }

    private func updateToolbar(_ page: UIViewController?) {
        page?.toolbarItems = buttons
        setToolbarHidden(buttons.count < 2, animated: false)
    }

    func navigationController(_ navigationController: UINavigationController, willShow viewController: UIViewController, animated: Bool) {
        updateToolbar(viewController)
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        saved.removeAll()
    }

    override var keyCommands: [UIKeyCommand]? {
        guard presentedViewController == nil else { return nil }
        var keys = [UIKeyCommand(title: String(localized: "Close"), action: #selector(close), input: "w", modifierFlags: .command)]
        for action in Self.tools where workspace?.availableActions.contains(action) == true {
            guard let (input, modifiers) = action.shortcut else { continue }
            keys.append(UIKeyCommand(title: action.label.title, action: #selector(switchTool(_:)),
                                     input: input, modifierFlags: modifiers, propertyList: action.rawValue))
        }
        return keys
    }

    @objc private func close() { workspace?.closeInspector() }

    @objc private func switchTool(_ command: UIKeyCommand) {
        guard let name = command.propertyList as? String, let action = WorkspaceAction(rawValue: name) else { return }
        workspace?.run(action)
    }
}
