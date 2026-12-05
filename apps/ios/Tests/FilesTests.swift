import XCTest

@testable import T3Code

final class FilesTests: XCTestCase {
    func testReopeningAnEditKeepsItsOriginalBytesAndCheckout() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let edits = FileEdits(root: root)
        let file = FileEdits.Key(environment: "studio", cwd: "/one", path: "./Sources/main.swift")
        let reopened = FileEdits.Key(environment: "studio", cwd: "/one", path: "Sources/main.swift")
        let elsewhere = FileEdits.Key(environment: "studio", cwd: "/two", path: "Sources/main.swift")
        let draft = FileEdits.Draft(original: "café", text: "unsaved")
        try await edits.save(draft, for: file)
        let folder = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        XCTAssertEqual(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        #if os(iOS) && !targetEnvironment(simulator)
        let saved = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first)
        let attributes = try FileManager.default.attributesOfItem(atPath: saved.path)
        XCTAssertEqual(attributes[.protectionKey] as? FileProtectionType, .complete)
        #endif

        let next = FileEdits(root: root)
        let recovered = try await next.read(reopened)
        let copy = try XCTUnwrap(recovered)
        XCTAssertEqual(copy.text, "unsaved")
        XCTAssertTrue(copy.matches("café"))
        XCTAssertFalse(copy.matches("cafe\u{301}"))
        let other = try await next.read(elsewhere)
        XCTAssertNil(other)
        try await next.save(nil, for: reopened)
        let cleared = try await next.read(file)
        XCTAssertNil(cleared)
    }

    func testRemovingAMachineRejectsLateEditsAndKeepsOtherMachines() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let edits = FileEdits(root: root)
        let studio = FileEdits.Key(environment: "studio", cwd: "/project", path: "main.swift")
        let laptop = FileEdits.Key(environment: "laptop", cwd: "/project", path: "main.swift")
        let draft = FileEdits.Draft(original: "line", text: "")
        try await edits.save(draft, for: studio)
        try await edits.save(draft, for: laptop)
        try await edits.remove(environment: "studio")
        try await edits.save(draft, for: studio)
        let fresh = FileEdits.Key(environment: "studio", cwd: "/project", path: "main.swift")
        let removed = try await edits.read(fresh)
        let retained = try await edits.read(laptop)
        XCTAssertNil(removed)
        XCTAssertEqual(retained?.text, "")
    }

    func testSavingRequiresTheEntireOriginalFileAndUnchangedBytes() throws {
        let original = try WorkspaceDocument(["contents": "café", "truncated": false])
        XCTAssertTrue(original.canReplace(original))
        XCTAssertFalse(try original.canReplace(WorkspaceDocument(["contents": "café", "truncated": true])))
        XCTAssertFalse(
            try original.canReplace(WorkspaceDocument(["contents": "café", "truncated": false, "readOnly": true])))
        // Swift considers these strings equal, but the remote file changed.
        XCTAssertFalse(try original.canReplace(WorkspaceDocument(["contents": "cafe\u{301}", "truncated": false])))
    }

    func testSearchLineJumpUsesTextKitOffsets() throws {
        let file = try WorkspaceDocument(["contents": "🧩\r\nabc\r\ndef", "truncated": false])
        XCTAssertEqual(file.range(ofLine: 2), NSRange(location: 4, length: 5))
        XCTAssertEqual(file.range(ofLine: 3), NSRange(location: 9, length: 3))
        XCTAssertEqual(file.range(ofLine: 90), NSRange(location: 12, length: 0))
    }

    func testDownloadedNamesStayInThePreviewDirectoryAndKeepTheFileType() {
        XCTAssertEqual(LocalAsset.filename("../../images/screenshot", mime: "image/png"), "screenshot.png")
        XCTAssertEqual(LocalAsset.filename("..\\..\\report.pdf", mime: nil), "report.pdf")
        XCTAssertEqual(LocalAsset.filename("..", mime: nil), "Attachment")
    }
}
