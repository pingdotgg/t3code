import XCTest

@testable import T3Code

final class FilesTests: XCTestCase {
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
