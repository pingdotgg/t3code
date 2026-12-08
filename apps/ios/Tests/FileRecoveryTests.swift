import UIKit
import XCTest

@testable import T3Code

final class FileRecoveryTests: XCTestCase {
    @MainActor
    func testComparisonKeepsItsEditorOutOfResumeUntilTheToolCloses() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Laptop",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: ["filesystem:read"])
        let workspace = WorkspaceController(environment: environment)
        await workspace.rpc.close()
        let project = Project(id: "one", title: "Project", workspaceRoot: "/project")
        let chat = ChatController(workspace: workspace, project: project, thread: nil)
        let files = WorkspaceFiles(rpc: workspace.rpc, environment: environment, cwd: project.workspaceRoot)
        for path in ["other.swift", "Tests/main.swift"] {
            let key = FileEdits.Key(environment: environment.id, cwd: files.cwd, path: path)
            try await FileEdits.shared.save(.init(original: "old", text: "draft"), for: key)
        }

        let window = UIWindow(windowScene: scene)
        let host = AppearanceObserver()
        window.rootViewController = host
        defer {
            window.isHidden = true
            chat.threadTools = nil
            workspace.stop()
        }
        await host.waitForAppearance(in: self) { window.isHidden = false }
        let tools = ThreadTools(workspace: workspace)
        chat.threadTools = tools
        let file = SourceFileViewController(files: files, path: "./Tests/main.swift", line: nil, resumeEdit: true)
        tools.setViewControllers([file], animated: false)
        let opened = expectation(forNotification: FileRecoveryButton.editorChanged, object: file)
        await withCheckedContinuation { done in host.present(tools, animated: false) { done.resume() } }
        await fulfillment(of: [opened], timeout: 3)

        let button = FileRecoveryButton(chat: chat)
        let resume = try XCTUnwrap(button.arrangedSubviews.first { $0.accessibilityIdentifier == "files.resume" })
        // A pending draft notification can replace the first directory read.
        let listed = keyValueObservingExpectation(for: button, keyPath: "hidden", expectedValue: false)
        button.update()
        await fulfillment(of: [listed], timeout: 3)
        XCTAssertFalse(button.isHidden)
        XCTAssertTrue(resume.accessibilityLabel?.contains("other.swift") == true)
        let comparison = AppearanceObserver()
        await comparison.waitForAppearance(in: self) { tools.pushViewController(comparison, animated: false) }
        XCTAssertFalse(button.isHidden)
        XCTAssertTrue(resume.accessibilityLabel?.contains("other.swift") == true)
        await withCheckedContinuation { done in tools.dismiss(animated: false) { done.resume() } }
        XCTAssertFalse(button.isHidden)
        XCTAssertTrue(resume.accessibilityLabel?.contains("Tests/main.swift") == true)
        try await FileEdits.shared.remove(environment: environment.id)
    }
}
