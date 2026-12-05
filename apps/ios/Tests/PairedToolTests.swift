import UIKit
import XCTest
@testable import T3Code

@MainActor
final class PairedToolTests: XCTestCase {
    func testReturningToThePairReleasesTheToolStackForReuse() async throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Laptop",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: [])
        let workspace = WorkspaceController(environment: environment)
        defer { workspace.stop() }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let original = AppearanceObserver()
        let otherColumn = WorkspaceColumn(rootViewController: original)
        window.rootViewController = otherColumn
        defer { window.isHidden = true }
        await original.waitForAppearance(in: self) { window.isHidden = false }

        let tools = ThreadTools(workspace: workspace)
        let context = ThreadTools.Context(thread: "thread", directory: "/project")
        tools.select(.changes, context: context, replacing: false) { UITableViewController() }
        let page = PairedToolPage(tools: tools)
        otherColumn.pushViewController(page, animated: false)
        let diff = UITableViewController()
        let options = UIBarButtonItem()
        diff.navigationItem.rightBarButtonItem = options
        tools.pushViewController(diff, animated: false)
        window.layoutIfNeeded()
        XCTAssertNotNil(diff.viewIfLoaded?.window)
        XCTAssertTrue(otherColumn.isNavigationBarHidden)
        XCTAssertFalse(tools.isNavigationBarHidden)
        XCTAssertTrue(diff.navigationItem.leftItemsSupplementBackButton)
        XCTAssertEqual(diff.navigationItem.leftBarButtonItem?.accessibilityIdentifier, "tools.close")
        XCTAssertTrue(diff.navigationItem.rightBarButtonItem === options)
        if #available(iOS 26, *) { XCTAssertEqual(diff.navigationItem.subtitle, "Laptop") }

        tools.select(.changes, context: context, replacing: false, preserveStack: true) { UIViewController() }
        XCTAssertTrue(tools.topViewController === diff)
        page.close()
        XCTAssertTrue(otherColumn.topViewController === original)
        XCTAssertFalse(otherColumn.isNavigationBarHidden)
        XCTAssertNil(tools.parent)

        otherColumn.pushViewController(PairedToolPage(tools: tools), animated: false)
        window.layoutIfNeeded()
        XCTAssertNotNil(diff.viewIfLoaded?.window)
        page.close()
        XCTAssertTrue(otherColumn.isNavigationBarHidden)
        await original.waitForAppearance(in: self) {
            otherColumn.setViewControllers([original], animated: false)
            XCTAssertFalse(otherColumn.isNavigationBarHidden)
            XCTAssertNil(tools.parent)
        }
    }
}
