import UIKit
import XCTest
@testable import T3Code

final class SharedImportTests: XCTestCase {
    @MainActor
    private func fixture(writable: Bool = true) throws -> (URL, SharedInbox, WorkspaceController, ChatController) {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        let inbox = try SharedInbox(directory: root)
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Test",
            baseURL: URL(string: "https://example.invalid")!, isCloud: false,
            permissions: writable ? ["orchestration:operate"] : [])
        let workspace = WorkspaceController(environment: environment)
        let page = ChatController(workspace: workspace, project: Project(id: "p", title: "Test"), thread: nil)
        addTeardownBlock { @MainActor in
            workspace.stop()
            ComposerDrafts.remove(environmentID: environment.id)
            try FileManager.default.removeItem(at: root)
        }
        return (root, inbox, workspace, page)
    }

    @MainActor
    func testSharedImageSurvivesInboxRemovalAndDraftReopen() async throws {
        let (root, inbox, workspace, page) = try fixture()
        let checkout: JSON = ["type": "existing_worktree", "worktreePath": "/work/feature", "branch": "feature"]
        let model = ChatSelection(instanceId: "devReplay", model: "multi-turn")
        ComposerDrafts.save(ComposerDraft(text: "Check this", choice: model, workspace: checkout), for: page.draftID)
        let url = root.appending(path: "diagram.png")
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { _ in }
        try png.write(to: url)
        let share = try inbox.begin()
        try share.add(text: "Keep the labels")
        try share.add(file: url)
        let entry = try inbox.entry(share.commit())
        try FileManager.default.removeItem(at: url)
        let imported = try await SharedItemsController.importEntry(entry, files: entry.files, directory: root) { page }
        XCTAssertTrue(imported === page)
        XCTAssertEqual(try inbox.ids(), [])
        let reopened = ChatController(workspace: workspace, project: page.project, thread: nil)
        XCTAssertEqual(reopened.selectedWorkspace, checkout)
        let saved = try ComposerDrafts.read(reopened.draftID)
        XCTAssertEqual(saved.text, "Check this\n\nKeep the labels")
        XCTAssertEqual(saved.choice, model)
        XCTAssertNil(saved.pendingSend)
        let copy = try XCTUnwrap(saved.attachments.first)
        XCTAssertEqual(copy.name, "diagram.png")
        XCTAssertEqual(try Data(contentsOf: copy.fileURL), png)
    }

    @MainActor
    func testUnsupportedFileCanBeDeselectedAndTextImportsOnlyOnce() async throws {
        let (root, inbox, _, page) = try fixture()
        let url = root.appending(path: "note.txt")
        try Data("Contents".utf8).write(to: url)
        let share = try inbox.begin()
        try share.add(file: url)
        try share.add(text: "Please review")
        let entry = try inbox.entry(share.commit())
        do {
            _ = try await SharedItemsController.importEntry(entry, files: entry.files, directory: root) { page }
            XCTFail("This host has no file support.")
        } catch is ComposerProblem {}
        XCTAssertEqual(try inbox.ids(), [entry.id])
        XCTAssertEqual(try ComposerDrafts.read(page.draftID), ComposerDraft())
        _ = try await SharedItemsController.importEntry(entry, files: [], directory: root) { page }
        do {
            _ = try await SharedItemsController.importEntry(entry, files: [], directory: root) { page }
            XCTFail("A stale selection must not append the same text twice.")
        } catch {}
        XCTAssertEqual(try ComposerDrafts.read(page.draftID), ComposerDraft(text: "Please review"))
        XCTAssertEqual(try inbox.ids(), [])
    }

    @MainActor
    func testChangedDraftAndUnconfirmedSendKeepShareForLater() async throws {
        let (root, inbox, workspace, page) = try fixture()
        page.loadViewIfNeeded()
        let share = try inbox.begin()
        try share.add(text: "More context")
        let entry = try inbox.entry(share.commit())
        let newer = ComposerDraft(text: "Newer draft")
        ComposerDrafts.save(newer, for: page.draftID)
        do {
            _ = try await SharedItemsController.importEntry(entry, files: [], directory: root) { page }
            XCTFail("The open editor is stale.")
        } catch WorkspaceError.unavailable {}
        let current = ChatController(workspace: workspace, project: page.project, thread: nil)
        current.loadViewIfNeeded()
        let pending = try current.composer.beginSend(newer.message, threadID: nil, workspace: nil)
        do {
            _ = try await SharedItemsController.importEntry(entry, files: [], directory: root) { current }
            XCTFail("The original send still needs confirmation.")
        } catch is ComposerProblem {}
        XCTAssertEqual(try ComposerDrafts.read(page.draftID).pendingSend, pending)
        XCTAssertEqual(try ComposerDrafts.read(page.draftID).text, newer.text)
        XCTAssertEqual(try inbox.ids(), [entry.id])
    }

    @MainActor
    func testReadOnlyDestinationLeavesShareUntouched() async throws {
        let (root, inbox, _, page) = try fixture(writable: false)
        let share = try inbox.begin()
        try share.add(text: "Review")
        let entry = try inbox.entry(share.commit())
        do {
            _ = try await SharedItemsController.importEntry(entry, files: [], directory: root) { page }
            XCTFail("A read-only machine cannot receive a draft.")
        } catch WorkspaceError.readOnly {}
        XCTAssertEqual(try inbox.ids(), [entry.id])
        XCTAssertEqual(try ComposerDrafts.read(page.draftID), ComposerDraft())
    }
}
