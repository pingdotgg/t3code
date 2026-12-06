import UIKit

// UIKit can put a nested navigation toolbar across both columns. Keep the
// switcher in the same pane as the tools and give them the remaining space.
final class ToolPane: UIViewController {
    private let tools: ThreadTools
    private let switcher = UIStackView()
    private var needsSwitcher: Bool { switcher.arrangedSubviews.count > 1 }
    private var bottom: NSLayoutConstraint?
    var showsThread = false {
        didSet { if showsThread != oldValue { tools.updateButtons() } }
    }

    init(tools: ThreadTools) {
        self.tools = tools
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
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
        // The keyboard guide can move without a layout pass in this pane.
        NotificationCenter.default.addObserver(self, selector: #selector(updateSwitcherVisibility),
            name: UIResponder.keyboardDidChangeFrameNotification, object: nil)
        attachTools()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateSwitcherVisibility()
    }

    @objc private func updateSwitcherVisibility() {
        // Hide covered buttons from accessibility. Keep the tool frame steady
        // so the editor can still measure the keyboard and show its own keys.
        let keyboard = view.keyboardLayoutGuide.layoutFrame
        let covered = !keyboard.isEmpty && keyboard.minY <= switcher.frame.minY
        let hidden = !needsSwitcher || covered
        if switcher.isHidden != hidden { switcher.isHidden = hidden }
    }

    func showSwitcher(_ items: [WorkspaceAction], selected: WorkspaceAction?, run: @escaping (WorkspaceAction) -> Void) {
        switcher.arrangedSubviews.forEach { $0.removeFromSuperview() }
        if showsThread {
            addButton(String(localized: "Thread"), symbol: "t3-message-square", id: "thread", active: false) { [weak self] in
                (self?.parent as? ChatColumns)?.showChat()
            }
        }
        for item in items {
            addButton(item.label.title, symbol: item.label.symbol, id: item.rawValue, active: item == selected) { run(item) }
        }
        updateSwitcherVisibility()
        bottom?.isActive = false
        bottom = tools.view.bottomAnchor.constraint(equalTo: needsSwitcher ? switcher.topAnchor : view.bottomAnchor)
        bottom?.isActive = true
    }

    private func addButton(_ title: String, symbol: String, id: String, active: Bool, run: @escaping () -> Void) {
        var config = UIButton.Configuration.plain()
        config.contentInsets = .zero
        config.image = UIImage.workspaceIcon(symbol)
        config.imagePlacement = .top
        config.imagePadding = 3
        config.baseForegroundColor = active ? .label : .secondaryLabel
        config.attributedTitle = AttributedString(title, attributes: AttributeContainer()
            .font(UIFont.systemFont(ofSize: 11, weight: active ? .semibold : .regular)))
        config.titleLineBreakMode = .byTruncatingTail
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in run() })
        button.accessibilityLabel = title
        button.accessibilityIdentifier = "tools." + id
        button.showsLargeContentViewer = true
        button.largeContentTitle = title
        button.largeContentImage = config.image
        if active { button.accessibilityTraits.insert(.selected) }
        switcher.addArrangedSubview(button)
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
