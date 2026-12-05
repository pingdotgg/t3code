import UIKit
import XCTest
@testable import T3Code

final class WorkspaceCommandTests: XCTestCase {
    @MainActor
    func testThreadShortcutsFollowTheSecondChatAndItsToolWhileMainIsADraft() throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Desk",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: [])
        let workspace = WorkspaceController(environment: environment)
        defer {
            workspace.closeInspector()
            workspace.stop()
            UserDefaults.standard.removeObject(forKey: "openThread/" + environment.id)
        }
        let project = Project(id: "project", title: "Orbit")
        workspace.newThread(project)
        let draft = try XCTUnwrap(workspace.chat)
        let second = ChatController(workspace: workspace, project: project,
            thread: ThreadSummary(id: "second", projectId: project.id, title: "Second"))
        workspace.presentInspector(WorkspaceColumn(rootViewController: second), active: .second)

        XCTAssertTrue(workspace.availableActions.contains(.find))
        XCTAssertEqual(workspace.menuActions([.copyLink]).count, 1)
        XCTAssertTrue(workspace.menuActions([.copyLink], from: draft).isEmpty)

        workspace.showTool(.files, from: second) { UIViewController() }
        XCTAssertTrue(workspace.availableActions.contains(.messages))
        workspace.closeTool(from: second)
        workspace.revealConversation(draft)
        XCTAssertFalse(workspace.availableActions.contains(.find))
        XCTAssertEqual(workspace.menuActions([.copyLink], from: second).count, 1)
    }
}
