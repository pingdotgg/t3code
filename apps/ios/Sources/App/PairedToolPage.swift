import UIKit

// Cover the other conversation with the source chat's tool stack. Popping
// this page restores that conversation without changing either selection.
final class PairedToolPage: UIViewController {
    let tools: ThreadTools
    private var previousBarHidden: Bool?

    init(tools: ThreadTools) {
        self.tools = tools
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        attachTools()
    }

    private func attachTools() {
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
            tools.view.topAnchor.constraint(equalTo: view.topAnchor),
            tools.view.bottomAnchor.constraint(equalTo: view.bottomAnchor)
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
        if parent == nil { detachTools() }
        else if isViewLoaded { attachTools() }
    }

    func close() {
        guard let navigationController, navigationController.topViewController === self else { return }
        // UIKit can defer didMove(nil) even for an unanimated pop. The other
        // column can need this same stack before that callback arrives.
        if navigationController.popViewController(animated: false) === self { detachTools() }
    }
}
