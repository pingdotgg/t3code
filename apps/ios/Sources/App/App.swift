import GameController
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {}

@MainActor
final class BackgroundSave {
    private var id = UIBackgroundTaskIdentifier.invalid

    static func run(_ name: String, save: @escaping @MainActor () async -> Void) {
        let time = BackgroundSave()
        time.id = UIApplication.shared.beginBackgroundTask(withName: name) { time.end() }
        Task {
            await save()
            time.end()
        }
    }

    private func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

@MainActor
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var rootWorkspace: WorkspaceController? { window?.rootViewController as? WorkspaceController }
    private var workspace: WorkspaceController? { rootWorkspace?.visibleWorkspace }
    private let sessions = WorkspaceSessions()
    private weak var settings: AccountsViewController?
    private var restoring: Task<Void, Never>?
    private var pendingRoute: WorkspaceRoute?
    private var incomingURL: URL?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        self.window = window
        AppAppearance.current.apply(to: window)
        window.backgroundColor = .appBackground
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            // Observe the window so a presented reader gets the same behavior as chat.
            var wasOpen = false
            window.addInteraction(UIHingeInteraction { [weak window] _, update in
                guard let window, let status = update.hinge?.status, status != .unknown else { return }
                defer { wasOpen = status != .closed }
                guard wasOpen, status == .closed, GCKeyboard.coalesced == nil,
                      let input = window.focusedInput, input.markedTextRange == nil else { return }
                // Carry the insertion point across the fold. Restoring focus later
                // could interrupt a new selection in the other pane.
                if let composer = input as? ComposerEditor, composer.isEditable { return }
                if let editor = input as? InlineSourceTextView, editor.isEditable { return }
                input.resignFirstResponder()
            })
        }
        #endif
        // Hosted tests supply their own windows and must never reconnect a saved account.
        guard ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else {
            window.rootViewController = UIViewController()
            window.makeKeyAndVisible()
            return
        }
        sessions.widgets = WorkspaceWidgets(sessions: sessions)
        incomingURL = connectionOptions.urlContexts.first?.url
        sessions.configure = { [weak self] in self?.configure($0) }
        sessions.onActivate = { [weak self] target, done in self?.activate(target, then: done) }
        sessions.onStatus = { [weak self] in self?.settings?.refreshConnections() }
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
                let resume = pendingRoute == nil && incomingURL == nil
                sessions.restore(saved, preparingLaunch: resume && window?.rootViewController == nil)
                if resume {
                    await sessions.preferred?.prepareForLaunch()
                    guard !Task.isCancelled else { return }
                }
                activate(sessions.preferred)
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
        sessions.sceneActive = true
        workspace?.setForeground(true)
        for controller in sessions.machines { controller.wake() }
        workspace?.checkSharedItems()
        let nav = window?.rootViewController as? UINavigationController
        (nav?.viewControllers.first as? AccountsViewController)?.refreshSharedItems()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        workspace?.visibleWorkspace.rememberTool()
        sessions.sceneActive = false
        workspace?.setForeground(false)
        let open = sessions.machines
        for controller in open { controller.saveReadingPosition() }
        ComposerDrafts.persist()
        guard !open.isEmpty else { return }
        BackgroundSave.run("Save recent conversations") {
            for controller in open { await controller.data.flushCache() }
        }
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        ReadAloud.stopAll()
        restoring?.cancel()
        sessions.stop()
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
        if url == WidgetSnapshot.settingsURL, let widgets = sessions.widgets {
            if let navigation = settings?.navigationController ?? (window?.rootViewController as? UINavigationController) {
                if navigation.topViewController is LocalSettingsViewController { return }
                navigation.pushViewController(LocalSettingsViewController(workspace: workspace, saved: sessions.saved, widgets: widgets),
                                              animated: true)
            } else if let workspace {
                showSettings(for: workspace, widgets: true)
            }
            return
        }
        if sessions.widgets?.open(url) == true { return }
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
        let form = PairViewController(onConnected: { [weak self] in self?.openSaved($0) })
        form.incomingLink = url.absoluteString
        form.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak form] _ in
            form?.dismiss(animated: true)
        })
        window?.rootViewController?.frontController.presentWorkspaceSheet(form)
    }

    private func configure(_ controller: WorkspaceController) {
        controller.onSwitch = { [weak self, weak controller] next, route in
            guard let self, let controller, rootWorkspace?.openWorkspaces.contains(controller) == true else { return }
            if !sessions.isEnabled(next.id) { sessions.setEnabled(next.id, true) }
            guard let target = sessions.machine(next.id) else { controller.reportFailure(WorkspaceError.missingMachine); return }
            controller.saveReadingPosition()
            if let route, route.isLinked, controller.chat != nil || controller.parentMachine != nil {
                controller.visit(next, route: route) { _ in target }
            } else {
                if route != nil { target.skipRestoration() }
                activate(target) { if let route { target.follow(route) } }
            }
        }
        controller.onSettings = { [weak self, weak controller] in self?.showSettings(for: controller) }
        controller.onReconnect = { [weak self, weak controller] in
            guard let self, let controller, sessions.machine(controller.environment.id) === controller else { return }
            showSettings(for: workspace, reconnect: controller.environment.isCloud)
        }
        controller.onRoutes = { [weak self, weak controller] in
            guard let self, let controller, sessions.machine(controller.environment.id) === controller else { return }
            // A notice in All machines can belong to a workspace that has no window.
            showSettings(for: workspace, routesFor: controller.environment)
        }
    }

    private func openSaved(_ environment: SavedEnvironment) {
        sessions.save(environment, reconnect: sessions.machine(environment.id)?.requiresSignIn == true)
        activate(sessions.machine(environment.id))
    }

    private func showSettings(for source: WorkspaceController?, reconnect: Bool? = nil, widgets: Bool = false,
                              routesFor: SavedEnvironment? = nil) {
        guard let workspace = source ?? workspace else { return }
        let accounts = accounts(for: workspace)
        let nav = SettingsNavigation(rootViewController: accounts)
        if widgets {
            let device = LocalSettingsViewController(workspace: workspace, saved: sessions.saved, widgets: sessions.widgets)
            nav.setViewControllers([accounts, device], animated: false)
        }
        workspace.placeSheet(nav)
        nav.onClose = { [weak self] in
            guard let self, let rootWorkspace,
                  rootWorkspace.openWorkspaces.contains(where: { self.sessions.machine($0.environment.id) !== $0 }) else { return }
            activate(sessions.preferred)
        }
        workspace.frontController.present(nav, animated: true) {
            if let routesFor { accounts.showRoutes(routesFor) }
            else if let reconnect { accounts.openConnection(cloud: reconnect) }
        }
    }

    private func activate(_ target: WorkspaceController?, then done: @escaping () -> Void = {}) {
        let previous = rootWorkspace?.openWorkspaces ?? []
        for controller in previous { controller.saveReadingPosition() }
        let show = { [weak self] in
            guard let self else { return }
            for controller in previous.dropFirst() { controller.finishVisit() }
            sessions.display(target)
            if let target {
                if rootWorkspace !== target { window?.rootViewController = target }
                if let route = pendingRoute {
                    pendingRoute = nil
                    follow(route)
                }
            } else {
                window?.rootViewController = HorizontalNavigation(rootViewController: accounts(for: nil))
            }
            // Fast credential reads can finish while a temporary root is still appearing.
            if window?.isHidden == true { window?.makeKeyAndVisible() }
            done()
            if let target, target.opening == nil { sessions.recordSelection(in: target) }
        }
        if let root = window?.rootViewController, root.presentedViewController != nil {
            (root.presentedViewController as? SettingsNavigation)?.onClose = nil
            root.dismiss(animated: false, completion: show)
        } else { show() }
    }

    private func accounts(for workspace: WorkspaceController?) -> AccountsViewController {
        let page = AccountsViewController(workspace: workspace,
            onConnected: { [weak self] in self?.openSaved($0) },
            onRemoved: { [weak self] in self?.restore() },
            onChangedAccount: { [weak self] in
                guard let self else { return }
                Task { [self] in
                    do {
                        self.sessions.restore(try await EnvironmentAuth.shared.saved())
                        self.activate(nil) { [weak self] in self?.settings?.openConnection(cloud: true) }
                    } catch { self.window?.rootViewController?.reportFailure(error) }
                }
            })
        page.widgets = sessions.widgets
        page.onCloudReset = { [weak self] direct in
            guard let self else { return }
            // Settings stays up during cleanup. A stopped workspace can still be visible behind it.
            for machine in rootWorkspace?.openWorkspaces ?? [] where machine.environment.isCloud {
                machine.viewIfLoaded?.isHidden = true
            }
            sessions.restore(direct)
        }
        page.isEnabled = { [weak self] in self?.sessions.isEnabled($0) ?? false }
        page.onSetEnabled = { [weak self] in self?.sessions.setEnabled($0, $1) }
        page.onSaved = { [weak self] in self?.sessions.save($0, reconnect: true) }
        page.status = { [weak self] id in
            guard let machine = self?.sessions.machine(id) else { return nil }
            return machine.sidebar.statusMessage ?? (machine.connected ? String(localized: "Connected") : nil)
        }
        page.activeMachine = { [weak self] id in
            guard let machine = self?.sessions.machine(id), machine.connected else { return nil }
            return machine
        }
        settings = page
        return page
    }
}

private extension UIView {
    var focusedInput: (UIView & UITextInput)? {
        if isFirstResponder { return self as? (UIView & UITextInput) }
        for child in subviews {
            if let input = child.focusedInput { return input }
        }
        return nil
    }
}

// Keep the switches available while the user changes several connections.
// Choose a replacement for a disabled machine after Settings actually closes.
private final class SettingsNavigation: HorizontalNavigation {
    var onClose: (() -> Void)?
    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        guard isBeingDismissed || presentingViewController == nil else { return }
        let close = onClose
        onClose = nil
        DispatchQueue.main.async { close?() }
    }
}

extension UIViewController {
    var frontController: UIViewController {
        presentedViewController?.frontController ?? self
    }

    func reportFailure(_ error: Error, retry: (() -> Void)? = nil) {
        guard !(error is CancellationError), !Task.isCancelled else { return }
        let presenter = frontController
        let alert = presenter.paneConfirmation(title: String(localized: "Something went wrong"), message: error.localizedDescription,
                                                cancel: retry == nil ? String(localized: "OK") : String(localized: "Cancel"))
        if let retry {
            alert.addAction(UIAlertAction(title: String(localized: "Try again"), style: .default) { _ in retry() })
        }
        presenter.present(alert, animated: true)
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
