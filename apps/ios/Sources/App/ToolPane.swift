import UIKit

// UIKit can put a nested navigation toolbar across both columns. Keep the
// switcher in the same pane as the tools and give them the remaining space.
final class ToolPane: UIViewController {
    private let tools: ThreadTools
    private let switcher = ToolSwitcher()
    private var displayedTools: [WorkspaceAction]?
    private var bottom: NSLayoutConstraint?
    var showsThread = false {
        didSet {
            guard showsThread != oldValue else { return }
            updateSwitcherVisibility()
            tools.topViewController?.viewIfLoaded?.setNeedsLayout()
        }
    }

    init(tools: ThreadTools) {
        self.tools = tools
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        switcher.distribution = .fillEqually
        switcher.addInteraction(UILargeContentViewerInteraction())
        switcher.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(switcher)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            switcher.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            switcher.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            switcher.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            switcher.heightAnchor.constraint(equalToConstant: 48)
        ])
        attachTools()
    }

    func showThread() {
        guard showsThread else { return }
        (parent as? ChatColumns)?.showChat()
    }

    func showSwitcher(_ items: [WorkspaceAction], selected: WorkspaceAction?, run: @escaping (WorkspaceAction) -> Void) {
        // Keep button frames in place while the keyboard uncovers the switcher.
        if displayedTools == items {
            for (item, view) in zip(items, switcher.arrangedSubviews.dropFirst()) {
                guard let button = view as? UIButton,
                      button.accessibilityTraits.contains(.selected) != (item == selected) else { continue }
                style(button, title: item.label.title, active: item == selected)
            }
            return
        }
        if displayedTools == nil {
            addButton(String(localized: "Thread"), symbol: "t3-message-square", id: "thread", active: false) { [weak self] in
                self?.showThread()
            }
        } else {
            switcher.arrangedSubviews.dropFirst().forEach { $0.removeFromSuperview() }
        }
        displayedTools = items
        for item in items {
            addButton(item.label.title, symbol: item.label.symbol, id: item.rawValue, active: item == selected) { run(item) }
        }
        updateSwitcherVisibility()
    }

    private func updateSwitcherVisibility() {
        guard let displayedTools else { return }
        switcher.arrangedSubviews.first?.isHidden = !showsThread
        let needsSwitcher = displayedTools.count + (showsThread ? 1 : 0) > 1
        guard bottom == nil || switcher.isHidden == needsSwitcher else { return }
        switcher.isHidden = !needsSwitcher
        bottom?.isActive = false
        bottom = tools.view.bottomAnchor.constraint(equalTo: needsSwitcher ? switcher.topAnchor : view.bottomAnchor)
        // A fold can remove the tools before changing the switcher. Reattach
        // activates this constraint when the views share a parent again.
        bottom?.isActive = tools.view.superview === view
    }

    private func addButton(_ title: String, symbol: String, id: String, active: Bool, run: @escaping () -> Void) {
        var config = UIButton.Configuration.plain()
        config.contentInsets = .zero
        config.image = UIImage.workspaceIcon(symbol)
        config.imagePlacement = .top
        config.imagePadding = 3
        config.titleLineBreakMode = .byTruncatingTail
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in run() })
        style(button, title: title, active: active)
        button.accessibilityLabel = title
        button.accessibilityIdentifier = "tools." + id
        button.showsLargeContentViewer = true
        button.largeContentTitle = title
        button.largeContentImage = config.image
        switcher.addArrangedSubview(button)
    }

    private func style(_ button: UIButton, title: String, active: Bool) {
        button.configuration?.baseForegroundColor = active ? .label : .secondaryLabel
        button.configuration?.attributedTitle = AttributedString(title, attributes: AttributeContainer()
            .font(UIFont.systemFont(ofSize: 11, weight: active ? .semibold : .regular)))
        if active { button.accessibilityTraits.insert(.selected) }
        else { button.accessibilityTraits.remove(.selected) }
    }

    private func attachTools() {
        guard tools.parent == nil else { return }
        addChild(tools)
        // The split can finish resizing after this stack moves between columns.
        tools.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(tools.view)
        NSLayoutConstraint.activate([
            tools.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            tools.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            tools.view.topAnchor.constraint(equalTo: view.topAnchor)
        ])
        // Detaching the stack removes this constraint even when the tabs stay the same.
        bottom?.isActive = true
        tools.didMove(toParent: self)
    }

    private func detachTools() {
        guard tools.parent === self else { return }
        tools.willMove(toParent: nil)
        tools.view.removeFromSuperview()
        tools.view.translatesAutoresizingMaskIntoConstraints = true
        tools.removeFromParent()
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        if parent == nil { detachTools() }
        else if isViewLoaded { attachTools() }
    }
}

// Leave the buttons drawn under the keyboard so they slide into view on
// dismissal. The cover's guide can change without a layout pass in this pane.
private final class ToolSwitcher: UIStackView {
    override var accessibilityElementsHidden: Bool {
        get { super.accessibilityElementsHidden || superview?.keyboardLayoutGuide.layoutFrame.contains(frame) == true }
        set { super.accessibilityElementsHidden = newValue }
    }
}
