import UIKit
import XCTest
@testable import T3Code

@MainActor
final class DirectFileTests: XCTestCase {
    func testDirectFileIsOnTopBeforePresentationAndBackReturnsToFiles() throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Laptop",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: ["filesystem:read"])
        let workspace = WorkspaceController(environment: environment)
        defer { workspace.stop() }
        let tools = ThreadTools(workspace: workspace)
        let context = ThreadTools.Context(target: .thread("one"), directory: "/project")
        func select(_ path: String, resume: Bool = false) -> FilesViewController {
            let files = FilesViewController(rpc: workspace.rpc, environment: environment, cwd: context.directory)
            files.open(path: path, line: 7, resumeEdit: resume)
            tools.select(.files, context: context, replacing: true) { files }
            return files
        }

        let files = select("/project/main.ts")
        XCTAssertTrue(tools.topViewController is SourceFileViewController)
        tools.popViewController(animated: false)
        XCTAssertTrue(tools.topViewController === files)

        let preview = select("draft.png")
        XCTAssertTrue(tools.topViewController === preview)
        let resumed = select("draft.png", resume: true)
        XCTAssertTrue(tools.topViewController is SourceFileViewController)
        XCTAssertTrue(tools.viewControllers.first === resumed)
    }
}
