import UIKit
import XCTest

@testable import T3Code

final class FileRecoveryButtonTests: XCTestCase {
    @MainActor
    func testClosingAnEditorAfterCleanupOnlyOffersRemainingDrafts() async throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Laptop",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: ["filesystem:read"])
        let workspace = WorkspaceController(environment: environment)
        defer { workspace.stop() }
        await workspace.rpc.close()
        let project = Project(id: "one", title: "Project", workspaceRoot: "/project")
        let chat = ChatController(workspace: workspace, project: project, thread: nil)
        let other = FileEdits.Key(environment: environment.id, cwd: chat.cwd, path: "other.swift")
        let saved = FileEdits.Key(environment: environment.id, cwd: chat.cwd, path: "./main.swift")
        let draft = FileEdits.Draft(original: "old", text: "draft")
        _ = await FileEdits.shared.paths(environment: environment.id, cwd: chat.cwd)
        try await FileEdits.shared.save(draft, for: other)
        try await FileEdits.shared.save(draft, for: saved)
        let button = FileRecoveryButton(chat: chat)
        let resume = try XCTUnwrap(button.arrangedSubviews.first { $0.accessibilityIdentifier == "files.resume" })
        let listed = keyValueObservingExpectation(for: button, keyPath: "hidden", expectedValue: false)
        button.update()
        await fulfillment(of: [listed], timeout: 3)
        XCTAssertTrue(resume.accessibilityLabel?.contains("main.swift") == true)

        // The editor can close before the button finishes its next directory read.
        try await FileEdits.shared.save(nil, for: saved)
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: nil)
        XCTAssertFalse(button.isHidden)
        XCTAssertTrue(resume.accessibilityLabel?.contains("other.swift") == true)
        try await FileEdits.shared.save(nil, for: other)
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: nil)
        XCTAssertTrue(button.isHidden)
        try await FileEdits.shared.remove(environment: environment.id)
    }
}
