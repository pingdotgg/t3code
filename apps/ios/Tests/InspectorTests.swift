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
        let host = AppearanceObserver()
        window.rootViewController = host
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
        workspace.traitOverrides.horizontalSizeClass = .regular
        workspace.view.frame = CGRect(x: 0, y: 0, width: 960, height: 700)
        host.view.addSubview(workspace.view)
        workspace.didMove(toParent: host)
        await host.waitForAppearance(in: self) { window.isHidden = false }
        func resize(_ width: CGFloat, _ size: UIUserInterfaceSizeClass) {
            workspace.traitOverrides.horizontalSizeClass = size
            workspace.view.frame = CGRect(x: 0, y: 0, width: width, height: 700)
            workspace.view.setNeedsLayout()
            workspace.view.layoutIfNeeded()
        }
        let chat = ChatController(workspace: workspace, project: Project(id: "project", title: "Layout"), thread: nil)
        let conversation = AppearanceObserver()
        conversation.attach(to: chat)
        await conversation.waitForAppearance(in: self) { workspace.showChat(chat, linked: false) }
        let root = AppearanceObserver()
        let file = AppearanceObserver()
        await root.waitForAppearance(in: self) { workspace.showTool(.files) { root } }
        let nav = try XCTUnwrap(root.navigationController)
        await file.waitForAppearance(in: self) { nav.pushViewController(file, animated: false) }
        let changes = AppearanceObserver()
        await changes.waitForAppearance(in: self) { workspace.showTool(.changes) { changes } }
        XCTAssertTrue(nav.topViewController === changes)
        let sidebar = AppearanceObserver()
        sidebar.attach(to: workspace.sidebar)
        await sidebar.waitForAppearance(in: self) { workspace.closeInspector() }
        await file.waitForAppearance(in: self) { workspace.showTool(.files) { UIViewController() } }
        XCTAssertTrue(nav.topViewController === file)
        XCTAssertNotNil(file.viewIfLoaded?.window)
        XCTAssertFalse(workspace.isShowing(.primary))
        let hidden = expectation(description: "The compact split leaves only the file visible")
        conversation.onDisappear = { hidden.fulfill() }
        resize(390, .compact)
        await fulfillment(of: [hidden], timeout: 3)
        conversation.onDisappear = nil
        XCTAssertTrue(workspace.isCollapsed)
        XCTAssertNil(workspace.presentedViewController)
        XCTAssertTrue(nav.topViewController === file)
        XCTAssertNotNil(file.viewIfLoaded?.window)
        XCTAssertTrue(workspace.chat === chat)
        XCTAssertNil(chat.viewIfLoaded?.window)
        await conversation.waitForAppearance(in: self) { resize(960, .regular) }
        XCTAssertFalse(workspace.isCollapsed)
        XCTAssertTrue(file.navigationController === nav)
        XCTAssertNotNil(file.viewIfLoaded?.window)
        XCTAssertNotNil(workspace.chat?.viewIfLoaded?.window)
        await sidebar.waitForAppearance(in: self) { workspace.closeInspector() }
        XCTAssertTrue(workspace.isShowing(.primary))
        XCTAssertFalse(workspace.hasInspector)
        XCTAssertNotNil(workspace.chat?.viewIfLoaded?.window)
    }

    @MainActor
    func testSwitchingCheckoutAndOpeningExplicitLinksDiscardOldToolPages() throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Layout",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: [])
        let workspace = WorkspaceController(environment: environment)
        defer { workspace.stop() }
        let nav = ThreadTools(workspace: workspace)
        let context = ThreadTools.Context(target: .thread("one"), directory: "/first")
        nav.select(.files, context: context, replacing: false) { UIViewController() }
        nav.pushViewController(UIViewController(), animated: false)
        let link = UIViewController()
        nav.select(.files, context: context, replacing: true) { link }
        XCTAssertEqual(nav.viewControllers, [link])
        nav.select(.changes, context: context, replacing: false) { UIViewController() }
        let next = UIViewController()
        nav.select(.files, context: .init(target: .thread("one"), directory: "/second"), replacing: false) { next }
        XCTAssertEqual(nav.viewControllers, [next])
    }
}
