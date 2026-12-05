import UIKit
import XCTest
@testable import T3Code

final class WorkspaceCommandTests: XCTestCase {
    @MainActor
    func testUncoveringChatKeepsShortcutsOnTheFocusedComposer() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let host = AppearanceObserver()
        window.rootViewController = host
        let url = try XCTUnwrap(URL(string: "https://example.invalid"))
        func machine(_ name: String) -> WorkspaceController {
            WorkspaceController(environment: SavedEnvironment(id: UUID().uuidString, name: name,
                baseURL: url, isCloud: false, permissions: ["orchestration:operate"]))
        }
        let root = machine("Desk")
        let other = machine("Laptop")
        let animated = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        defer {
            window.endEditing(true)
            root.closeInspector()
            for workspace in [root, other] {
                workspace.stop()
                ComposerViewController.removeDrafts(environmentID: workspace.environment.id)
                UserDefaults.standard.removeObject(forKey: "openThread/" + workspace.environment.id)
            }
            window.isHidden = true
            previous?.makeKey()
            UIView.setAnimationsEnabled(animated)
        }
        host.addChild(root)
        root.traitOverrides.horizontalSizeClass = .regular
        root.view.frame = CGRect(x: 0, y: 0, width: 960, height: 700)
        host.view.addSubview(root.view)
        root.didMove(toParent: host)
        await host.waitForAppearance(in: self) { window.makeKeyAndVisible() }

        let project = Project(id: "project", title: "Orbit")
        root.newThread(project)
        other.newThread(project)
        let source = try XCTUnwrap(root.chat)
        let covered = try XCTUnwrap(other.chat)
        other.parentMachine = root
        let shown = AppearanceObserver()
        shown.attach(to: covered)
        await shown.waitForAppearance(in: self) { root.presentInspector(root.machineColumn(other)) }

        let file = AppearanceObserver()
        for focused in [true, false] {
            await file.waitForAppearance(in: self) { root.showTool(.files, from: source) { file } }
            if focused { source.composer.focus() } else { window.endEditing(true) }
            XCTAssertEqual(source.composer.hasFocus, focused)
            source.view.layoutIfNeeded()
            let action = try XCTUnwrap(source.navigationItem.rightBarButtonItem?.primaryAction)
            await shown.waitForAppearance(in: self) {
                UIButton(primaryAction: action).sendActions(for: .primaryActionTriggered)
            }
            XCTAssertEqual(source.composer.hasFocus, focused)
            XCTAssertTrue(root.shortcutWorkspace === (focused ? root : other))
        }
    }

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
