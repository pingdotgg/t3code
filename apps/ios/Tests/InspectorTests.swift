import UIKit
import XCTest
@testable import T3Code

final class AppearanceObserver: UIViewController {
    var onAppear: (() -> Void)?
    var onDisappear: (() -> Void)?

    func waitForAppearance(in test: XCTestCase, after action: () -> Void) async {
        let shown = test.expectation(description: "The page finished appearing")
        onAppear = { shown.fulfill() }
        defer { onAppear = nil }
        action()
        await test.fulfillment(of: [shown], timeout: 3)
    }

    func attach(to page: UIViewController) {
        page.addChild(self)
        page.view.addSubview(view)
        didMove(toParent: page)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        onDisappear?()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        onAppear?()
    }
}

final class InspectorTests: XCTestCase {
    @MainActor
    func testInspectorKeepsItsNavigationStackWhenFoldingAndUnfolding() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIViewController()
        window.rootViewController = host
        window.isHidden = false
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Layout",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: [])
        let workspace = WorkspaceController(environment: environment)
        let animated = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        defer {
            workspace.closeInspector()
            workspace.stop()
            window.isHidden = true
            UIView.setAnimationsEnabled(animated)
        }
        host.addChild(workspace)
        host.view.addSubview(workspace.view)
        workspace.didMove(toParent: host)
        func resize(_ width: CGFloat, _ size: UIUserInterfaceSizeClass) async {
            workspace.traitOverrides.horizontalSizeClass = size
            workspace.view.frame = CGRect(x: 0, y: 0, width: width, height: 700)
            workspace.view.setNeedsLayout()
            workspace.view.layoutIfNeeded()
            await withCheckedContinuation { continuation in
                DispatchQueue.main.async { continuation.resume() }
            }
            workspace.view.layoutIfNeeded()
        }
        await resize(960, .regular)
        workspace.newThread(Project(id: "project", title: "Layout"))
        let root = UIViewController()
        let file = AppearanceObserver()
        workspace.showTool(.files) { root }
        let nav = try XCTUnwrap(root.navigationController)
        nav.pushViewController(file, animated: false)
        let changes = UIViewController()
        workspace.showTool(.changes) { changes }
        XCTAssertTrue(nav.topViewController === changes)
        workspace.closeInspector()
        workspace.showTool(.files) { UIViewController() }
        XCTAssertTrue(nav.topViewController === file)
        await resize(960, .regular)
        XCTAssertNotNil(file.viewIfLoaded?.window)
        XCTAssertFalse(workspace.isShowing(.primary))
        await resize(390, .compact)
        // UIKit can move the visible inspector directly into a sheet without
        // another appearance callback for the file.
        if workspace.presentedViewController !== nav || file.viewIfLoaded?.window == nil {
            let sheet = expectation(description: "File appears in the compact sheet")
            file.onAppear = { sheet.fulfill() }
            await fulfillment(of: [sheet], timeout: 3)
            file.onAppear = nil
        }
        XCTAssertTrue(workspace.isCollapsed)
        XCTAssertTrue(workspace.presentedViewController === nav)
        XCTAssertTrue(nav.topViewController === file)
        XCTAssertNotNil(file.viewIfLoaded?.window)
        let column = expectation(description: "File returns to the expanded inspector")
        file.onAppear = { [weak workspace, weak nav] in
            if let nav, workspace?.viewController(for: .inspector) === nav { column.fulfill() }
        }
        await resize(960, .regular)
        await fulfillment(of: [column], timeout: 3)
        file.onAppear = nil
        XCTAssertFalse(workspace.isCollapsed)
        XCTAssertTrue(workspace.viewController(for: .inspector) === nav)
        XCTAssertNotNil(file.viewIfLoaded?.window)
        func finishTransition() async {
            await withCheckedContinuation { continuation in
                if workspace.transitionCoordinator?.animate(alongsideTransition: nil, completion: { _ in
                    continuation.resume()
                }) != true { continuation.resume() }
            }
            await resize(960, .regular)
        }
        await finishTransition()
        workspace.closeInspector()
        await finishTransition()
        XCTAssertTrue(workspace.isShowing(.primary))
        XCTAssertNil(workspace.viewController(for: .inspector))
        XCTAssertNotNil(workspace.chat?.viewIfLoaded?.window)
    }

    @MainActor
    func testSwitchingCheckoutAndOpeningExplicitLinksDiscardOldToolPages() throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Layout",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: [])
        let workspace = WorkspaceController(environment: environment)
        defer { workspace.stop() }
        let nav = ThreadTools(workspace: workspace)
        let context = ThreadTools.Context(thread: "one", directory: "/first")
        nav.select(.files, context: context, replacing: false) { UIViewController() }
        nav.pushViewController(UIViewController(), animated: false)
        let link = UIViewController()
        nav.select(.files, context: context, replacing: true) { link }
        XCTAssertEqual(nav.viewControllers, [link])
        nav.select(.changes, context: context, replacing: false) { UIViewController() }
        let next = UIViewController()
        nav.select(.files, context: .init(thread: "one", directory: "/second"), replacing: false) { next }
        XCTAssertEqual(nav.viewControllers, [next])
    }
}
