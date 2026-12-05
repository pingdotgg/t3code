import UIKit
import XCTest

@testable import T3Code

final class InlineEditorTests: XCTestCase {
    @MainActor
    func testOfflineResumeOpensTheLocalCopyInTheFilePaneAndBackKeepsIt() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Laptop",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false, permissions: ["filesystem:read"])
        let rpc = RPCClient(environmentID: environment.id)
        await rpc.close()
        let files = WorkspaceFiles(rpc: rpc, environment: environment, cwd: "/project")
        let key = FileEdits.Key(environment: environment.id, cwd: files.cwd, path: "main.swift")
        try await FileEdits.shared.save(.init(original: "old", text: "unsent"), for: key)
        let file = SourceFileViewController(files: files, path: "main.swift", line: nil, resumeEdit: true)
        let opened = expectation(forNotification: FileRecoveryButton.editorChanged, object: file)
        let window = UIWindow(windowScene: scene)
        let navigation = WorkspaceColumn(rootViewController: UIViewController())
        window.rootViewController = navigation
        window.isHidden = false
        defer { window.isHidden = true }
        navigation.pushViewController(file, animated: false)
        await fulfillment(of: [opened], timeout: 3)
        XCTAssertNil(navigation.presentedViewController)
        XCTAssertEqual(file.editingFilePath, "main.swift")
        let text = try XCTUnwrap(file.view.subviews.compactMap { $0 as? InlineSourceTextView }.first)
        XCTAssertEqual(text.text, "unsent")
        XCTAssertFalse(text.isEditable)
        navigation.popViewController(animated: false)
        let retained = try await FileEdits.shared.read(key)
        try await FileEdits.shared.remove(environment: environment.id)
        XCTAssertEqual(retained?.text, "unsent")
    }

    func testConditionalWriteUsesExactOriginalBytesAndRefusesStalePreflight() throws {
        let original = try WorkspaceDocument(["contents": "café", "truncated": false])
        let draft = FileEdits.Draft(original: original.text, text: "new contents")
        let payload = try original.writePayload(draft: draft, cwd: "/project", path: "main.swift", latest: original)
        XCTAssertEqual(payload["contents"], "new contents")
        XCTAssertEqual(payload["expectedContentSha256"],
                       "850f7dc43910ff890f8879c0ed26fe697c93a067ad93a7d50f466a7028a9bf4e")

        let changed = try WorkspaceDocument(["contents": "cafe\u{301}", "truncated": false])
        XCTAssertThrowsError(try original.writePayload(draft: draft, cwd: "/project", path: "main.swift", latest: changed)) {
            XCTAssertTrue(FileEditConflict.matches($0))
        }
        XCTAssertTrue(FileEditConflict.matches(RPCError("changed", detail: [
            "_tag": "ProjectWriteFileError", "failure": "content_changed"
        ])))
        XCTAssertFalse(FileEditConflict.matches(RPCError("offline")))
    }

    func testComparisonKeepsBothSidesAndOmitsDistantUnchangedLines() {
        let middle = (1...100).map(String.init).joined(separator: "\n")
        let server = "café\nserver\n" + middle + "\nlast\n"
        let draft = "cafe\u{301}\ndraft\n" + middle + "\nlast"
        let patch = FileComparison.patch(path: "main.swift", server: server, draft: draft)
        XCTAssertEqual(patch.lines.filter { $0.kind == .header }.count, 2)
        XCTAssertFalse(patch.lines.contains { $0.text == "50" })
        XCTAssertEqual(patch.lines.filter { $0.kind == .deletion }.map(\.text), ["café", "server", ""])
        XCTAssertEqual(patch.lines.filter { $0.kind == .addition }.map(\.text), ["cafe\u{301}", "draft"])
        XCTAssertEqual(patch.lines.last?.number, 104)
    }

    func testReviewKeepsTheDraftAndOnlyAcceptsTheReviewedServerVersion() throws {
        let reviewed = try WorkspaceDocument(["contents": "server", "truncated": false])
        let newer = try WorkspaceDocument(["contents": "later edit", "truncated": false])
        let draft = FileEdits.Draft(original: "old", text: "my edits")
        let updated = try XCTUnwrap(FileComparison.keep(draft, against: reviewed))
        XCTAssertEqual(updated.text, draft.text)
        XCTAssertTrue(updated.matches(reviewed.text))
        XCTAssertThrowsError(try reviewed.writePayload(draft: updated, cwd: "/", path: "a", latest: newer))
        let partial = try WorkspaceDocument(["contents": "part", "truncated": true])
        XCTAssertNil(FileComparison.keep(draft, against: partial))
    }

    @MainActor
    func testColoringKeepsSelectionAndUndoAcrossWrappedUnicodeLines() throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let host = UIViewController()
        window.rootViewController = host
        let text = InlineSourceTextView()
        text.inputView = UIView(frame: .zero)
        text.frame = CGRect(x: 0, y: 0, width: 240, height: 320)
        host.view.addSubview(text)
        window.makeKeyAndVisible()
        defer {
            text.resignFirstResponder()
            window.isHidden = true
            previous?.makeKey()
        }
        let original = "// 🧩 " + String(repeating: "wrapped ", count: 15) + "\r\nlet value = 1\n"
        text.text = original
        XCTAssertTrue(text.becomeFirstResponder())
        let range = (original as NSString).range(of: "1")
        text.selectedRange = range
        text.insertText("42")
        let selection = text.selectedRange
        let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        let starts = InlineSourceTextView.lines(in: text.text)
        XCTAssertEqual(starts, [0, (original as NSString).range(of: "let").location, text.textStorage.length])
        text.applyCodeStyle(ChatCode.highlight(text.text, language: "swift", font: font))
        text.showLines(starts, font: font)
        text.layoutIfNeeded()
        XCTAssertEqual(text.selectedRange, selection)
        XCTAssertEqual(text.text, original.replacingOccurrences(of: "1", with: "42"))
        let undo = try XCTUnwrap(text.undoManager)
        XCTAssertTrue(undo.canUndo)
        undo.undo()
        XCTAssertEqual(text.text, original)
        text.applyCodeStyle(ChatCode.highlight(text.text, language: "swift", font: font))
        undo.redo()
        XCTAssertEqual(text.text, original.replacingOccurrences(of: "1", with: "42"))
    }
}
