import UIKit

// The first page of a tool has no pop gesture. Keep the live tool attached
// during the drag. Detaching it would dismiss Find and disconnect Terminal
// even when the user cancels the return.
final class ToolReturnGesture: UIPanGestureRecognizer, UIGestureRecognizerDelegate {
    private weak var workspace: WorkspaceController?
    private var animation: UIViewPropertyAnimator?

    init(workspace: WorkspaceController) {
        self.workspace = workspace
        super.init(target: nil, action: nil)
        maximumNumberOfTouches = 1
        delaysTouchesBegan = true
        delegate = self
        addTarget(self, action: #selector(slide))
    }

    private var pane: ToolPane? {
        guard let workspace, let tools = workspace.chat?.threadTools, workspace.ownsInspector(tools),
              let pane = tools.parent as? ToolPane, pane.showsThread, tools.viewControllers.count == 1,
              tools.transitionCoordinator == nil, tools.presentedViewController == nil,
              workspace.presentedViewController == nil else { return nil }
        return pane
    }

    private var isRTL: Bool { view?.effectiveUserInterfaceLayoutDirection == .rightToLeft }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard animation == nil, let content = pane?.viewIfLoaded,
              touch.view?.isDescendant(of: content) == true else { return false }
        let x = touch.location(in: content).x
        return (isRTL ? content.bounds.maxX - x : x - content.bounds.minX) <= 36
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        let velocity = velocity(in: view)
        return pane != nil && (isRTL ? -velocity.x : velocity.x) > abs(velocity.y)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        other === (other.view as? UIScrollView)?.panGestureRecognizer
    }

    @objc private func slide() {
        guard let view else { return }
        let distance = max(1, view.bounds.width) * (isRTL ? -1 : 1)
        switch state {
        case .began:
            guard let pane, let columns = pane.parent as? ChatColumns,
                  let source = workspace?.chat, let tools = source.threadTools else { return }
            columns.display(trailingWidth: nil, previewChat: true)
            let animator = UIViewPropertyAnimator(duration: 0.25, curve: .easeOut) {
                pane.view.transform = CGAffineTransform(translationX: distance, y: 0)
            }
            animation = animator
            animator.addCompletion { [weak self, weak pane, weak source, weak tools] position in
                self?.animation = nil
                guard let pane else { return }
                pane.view.transform = .identity
                guard let columns = pane.parent as? ChatColumns, !columns.isSideBySide,
                      let workspace = self?.workspace, let source,
                      workspace.chat === source, let tools, source.threadTools === tools,
                      workspace.ownsInspector(tools) else { return }
                guard position == .end else { columns.showTool(); return }
                if let file = tools.topViewController as? SourceFileViewController, file.isTyping {
                    file.switchToChat()
                } else { pane.showThread() }
            }
            animator.pauseAnimation()
        case .changed:
            animation?.fractionComplete = min(1, max(0, translation(in: view).x / distance))
        case .ended, .cancelled, .failed:
            guard let animation else { return }
            let projected = animation.fractionComplete + velocity(in: view).x / distance * 0.16
            animation.isReversed = state != .ended || projected < 0.5
            let remaining = animation.isReversed ? animation.fractionComplete : 1 - animation.fractionComplete
            animation.continueAnimation(withTimingParameters: nil, durationFactor: max(0.2, remaining))
        default: break
        }
    }

    func cancelReturn() {
        animation?.stopAnimation(false)
        animation?.finishAnimation(at: .start)
    }
}

// UIKit can put a nested navigation toolbar across both columns. Keep the
// switcher in the same pane as the tools and give them the remaining space.
final class ToolPane: UIViewController {
    private final class PaneView: UIView {
        weak var tools: ThreadTools?

        override var accessibilityElementsHidden: Bool {
            get { super.accessibilityElementsHidden || tools?.topViewController?.presentedViewController is UIAlertController }
            set { super.accessibilityElementsHidden = newValue }
        }
    }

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

    override func loadView() {
        let pane = PaneView()
        pane.tools = tools
        view = pane
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        switcher.distribution = .fillEqually
        switcher.maximumContentSizeCategory = .large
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

// Keep drawing the buttons as the keyboard slides away. After an animated
// pop UIKit can leave the docked keyboard guide one page to the right.
private final class ToolSwitcher: UIStackView {
    override var accessibilityElementsHidden: Bool {
        get {
            if super.accessibilityElementsHidden { return true }
            guard let keyboard = superview?.keyboardLayoutGuide.layoutFrame else { return false }
            return keyboard.width >= bounds.width && keyboard.minY <= frame.minY
        }
        set { super.accessibilityElementsHidden = newValue }
    }
}
