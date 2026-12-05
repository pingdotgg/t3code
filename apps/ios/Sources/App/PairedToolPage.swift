import UIKit

// UIKit can put a nested navigation toolbar across both columns. Keep the
// switcher in the same pane as the tools and give them the remaining space.
class ToolPane: UIViewController {
    let tools: ThreadTools
    private let switcher = UIStackView()
    private var needsSwitcher: Bool { switcher.arrangedSubviews.count > 1 }
    private var bottom: NSLayoutConstraint?

    init(tools: ThreadTools) {
        self.tools = tools
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        switcher.distribution = .fillEqually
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

    func showSwitcher(_ items: [UIBarButtonItem]) {
        switcher.arrangedSubviews.forEach { $0.removeFromSuperview() }
        for item in items {
            guard let action = item.primaryAction else { continue }
            let button = UIButton(type: .system)
            button.setImage(action.image, for: .normal)
            button.addAction(action, for: .touchUpInside)
            button.accessibilityLabel = action.title
            button.accessibilityIdentifier = item.accessibilityIdentifier
            button.tintColor = item.tintColor
            button.setPreferredSymbolConfiguration(.init(pointSize: 19, weight: item.isSelected ? .bold : .regular), forImageIn: .normal)
            if item.isSelected { button.accessibilityTraits.insert(.selected) }
            switcher.addArrangedSubview(button)
        }
        updateSwitcherVisibility()
        bottom?.isActive = false
        bottom = tools.view.bottomAnchor.constraint(equalTo: needsSwitcher ? switcher.topAnchor : view.bottomAnchor)
        bottom?.isActive = true
    }

    fileprivate func attachTools() {
        if let prior = tools.parent as? PairedToolPage, prior !== self,
           prior.navigationController?.viewControllers.contains(prior) != true {
            prior.detachTools()
        }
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
        showSwitcher([])
        tools.didMove(toParent: self)
    }

    fileprivate func detachTools() {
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

// Popping this page restores the other conversation without changing either selection.
final class PairedToolPage: ToolPane {
    private var previousBarHidden: Bool?

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        attachTools()
        guard let navigationController else { return }
        if previousBarHidden == nil { previousBarHidden = navigationController.isNavigationBarHidden }
        navigationController.setNavigationBarHidden(true, animated: animated)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if navigationController?.topViewController !== self { restoreBar(animated: animated) }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isMovingFromParent { detachTools() }
    }

    private func restoreBar(animated: Bool) {
        guard let previousBarHidden else { return }
        navigationController?.setNavigationBarHidden(previousBarHidden, animated: animated)
        self.previousBarHidden = nil
    }

    override func willMove(toParent parent: UIViewController?) {
        if parent == nil {
            restoreBar(animated: false)
            // A swipe can still be cancelled. Keep its content on screen until
            // UIKit finishes, but release a replaced stack immediately.
            if !isSwipingBack { detachTools() }
        }
        super.willMove(toParent: parent)
    }

    private var isSwipingBack: Bool {
        guard let navigationController else { return false }
        var gestures = [navigationController.interactivePopGestureRecognizer]
        if #available(iOS 26, *) { gestures.append(navigationController.interactiveContentPopGestureRecognizer) }
        return navigationController.transitionCoordinator?.isInteractive == true ||
            gestures.contains { $0?.state == .began || $0?.state == .changed }
    }

    override func didMove(toParent parent: UIViewController?) {
        super.didMove(toParent: parent)
        if parent == nil {
            tools.source?.workspace?.updatePairIndicators()
            tools.source?.viewIfLoaded?.setNeedsLayout()
        }
    }

    func close() {
        guard let navigationController, navigationController.topViewController === self else { return }
        // UIKit can defer didMove(nil) even for an unanimated pop. The other
        // column can need this same stack before that callback arrives.
        if navigationController.popViewController(animated: false) === self { detachTools() }
    }
}
