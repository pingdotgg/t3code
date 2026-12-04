import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {}

@MainActor
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var rootWorkspace: WorkspaceController? { window?.rootViewController as? WorkspaceController }
    private var workspace: WorkspaceController? { rootWorkspace?.visibleWorkspace }
    private let activeKey = "activeEnvironment"
    private var restoring: Task<Void, Never>?
    private var pendingRoute: WorkspaceRoute?
    private var incomingURL: URL?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        self.window = window
        window.backgroundColor = .black
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        // Hosted tests supply their own windows and must never reconnect a saved account.
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        incomingURL = connectionOptions.urlContexts.first?.url
        HomeShortcuts.update()
        if let item = connectionOptions.shortcutItem { pendingRoute = shortcut(item) }
        restore()
    }

    private func restore() {
        restoring?.cancel()
        restoring = Task {
            do {
                let saved = try await EnvironmentAuth.shared.saved()
                guard !Task.isCancelled else { return }
                let id = UserDefaults.standard.string(forKey: activeKey)
                activate(saved.first { $0.id == id } ?? saved.first)
            } catch {
                activate(nil)
                window?.rootViewController?.reportFailure(error)
            }
            restoring = nil
            if let url = incomingURL {
                incomingURL = nil
                handle(url)
            }
        }
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        for controller in rootWorkspace?.openWorkspaces ?? [] { controller.wake() }
        workspace?.checkSharedItems()
        let nav = window?.rootViewController as? UINavigationController
        (nav?.viewControllers.first as? AccountsViewController)?.refreshSharedItems()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        let open = rootWorkspace?.openWorkspaces ?? []
        for controller in open { controller.saveReadingPosition() }
        ComposerDrafts.persist()
        guard !open.isEmpty else { return }
        let app = UIApplication.shared
        let task = app.beginBackgroundTask(withName: "Save recent conversations")
        Task {
            for controller in open { await controller.data.flushCache() }
            if task != .invalid { app.endBackgroundTask(task) }
        }
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        restoring?.cancel()
        rootWorkspace?.stop()
    }

    func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
        guard let url = contexts.first?.url else { return }
        if restoring != nil { incomingURL = url }
        else { handle(url) }
    }

    private func shortcut(_ item: UIApplicationShortcutItem) -> WorkspaceRoute? {
        if item.type == HomeShortcuts.compose { return .compose }
        guard let target = HomeShortcuts.target(item) else { return nil }
        return .recent(host: target.host, id: target.thread)
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        guard let route = shortcut(shortcutItem) else { completionHandler(false); return }
        follow(route)
        completionHandler(true)
    }

    private func follow(_ route: WorkspaceRoute) {
        guard let workspace else { pendingRoute = route; return }
        workspace.skipRestoration()
        DispatchQueue.main.async { [weak self, weak workspace] in
            guard let workspace, self?.workspace === workspace else { return }
            workspace.follow(route)
        }
    }

    private func handle(_ url: URL) {
        if url.scheme == "t3code-native", url.host == "pair" {
            presentPairing(url)
            return
        }
        do {
            if let link = try ConversationLink(url) { follow(.link(link)) }
        } catch { window?.rootViewController?.reportFailure(error) }
    }

    private func presentPairing(_ url: URL) {
        guard url.scheme == "t3code-native", url.host == "pair" else { return }
        let form = PairViewController(onConnected: { [weak self] in self?.activate($0) })
        form.incomingLink = url.absoluteString
        form.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak form] _ in
            form?.dismiss(animated: true)
        })
        window?.rootViewController?.frontController.present(UINavigationController(rootViewController: form), animated: true)
    }

    private func makeWorkspace(_ environment: SavedEnvironment) -> WorkspaceController {
        let controller = WorkspaceController(environment: environment)
        controller.onSwitch = { [weak self, weak controller] next, route in
            guard let self, let controller, workspace === controller else { return }
            controller.saveReadingPosition()
            if let route, route.isLinked, controller.chat != nil || controller.parentMachine != nil {
                controller.visit(next, route: route, make: makeWorkspace)
            } else {
                pendingRoute = route
                activate(next)
            }
        }
        controller.onSettings = { [weak self, weak controller] in
            guard let self, let controller else { return }
            controller.present(UINavigationController(rootViewController: accounts(for: controller)), animated: true)
        }
        controller.onReconnect = { [weak self, weak controller] in
            guard let self, let controller else { return }
            let accounts = accounts(for: controller)
            let nav = UINavigationController(rootViewController: accounts)
            controller.frontController.present(nav, animated: true) {
                accounts.openConnection(cloud: environment.isCloud)
            }
        }
        return controller
    }

    private func activate(_ environment: SavedEnvironment?) {
        rootWorkspace?.stop()
        UserDefaults.standard.set(environment?.id, forKey: activeKey)
        window?.rootViewController?.dismiss(animated: false)
        if let environment {
            window?.rootViewController = makeWorkspace(environment)
        } else {
            window?.rootViewController = UINavigationController(rootViewController: accounts(for: nil))
        }
        if workspace != nil, let route = pendingRoute {
            pendingRoute = nil
            follow(route)
        }
    }

    private func accounts(for workspace: WorkspaceController?) -> AccountsViewController {
        AccountsViewController(workspace: workspace, onConnected: { [weak self] in
            self?.workspace?.saveReadingPosition()
            self?.activate($0)
        },
                               onRemoved: { [weak self] in self?.restore() },
                               onChangedAccount: { [weak self] in
            guard let self else { return }
            activate(nil)
            let nav = window?.rootViewController as? UINavigationController
            (nav?.topViewController as? AccountsViewController)?.openConnection(cloud: true)
        })
    }
}

extension UIViewController {
    var frontController: UIViewController {
        presentedViewController?.frontController ?? self
    }

    func reportFailure(_ error: Error, retry: (() -> Void)? = nil) {
        guard !(error is CancellationError), !Task.isCancelled else { return }
        let alert = UIAlertController(title: String(localized: "Something went wrong"), message: error.localizedDescription, preferredStyle: .alert)
        if let retry {
            alert.addAction(UIAlertAction(title: String(localized: "Try again"), style: .default) { _ in retry() })
        }
        alert.addAction(UIAlertAction(title: retry == nil ? String(localized: "OK") : String(localized: "Cancel"), style: .cancel))
        frontController.present(alert, animated: true)
    }

    func performAction(_ action: @escaping @MainActor () async throws -> Void) {
        Task { [weak self] in
            do { try await action() }
            catch { self?.reportFailure(error) }
        }
    }
}

enum WorkspaceError: LocalizedError {
    case unavailable, noModel, missingMachine, readOnly
    var errorDescription: String? {
        switch self {
        case .unavailable: String(localized: "This workspace is no longer open.")
        case .missingMachine: String(localized: "Connect to that machine in Settings first.")
        case .readOnly: String(localized: "This thread is read only.")
        case .noModel: String(localized: "Select a model to continue.")
        }
    }
}
