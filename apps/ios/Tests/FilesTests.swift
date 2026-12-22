import XCTest

@testable import T3Code

final class FilesTests: XCTestCase {
    func testSearchLineJumpUsesTextKitOffsets() throws {
        let file = try WorkspaceDocument(["contents": "🧩\r\nabc\r\ndef", "byteLength": 14, "truncated": false])
        let source = file.text as NSString
        XCTAssertEqual(WorkspaceDocument.range(ofLine: 2, in: source), NSRange(location: 4, length: 5))
        XCTAssertEqual(WorkspaceDocument.range(ofLine: 3, in: source), NSRange(location: 9, length: 3))
        XCTAssertEqual(WorkspaceDocument.range(ofLine: 90, in: source), NSRange(location: 12, length: 0))
    }

    func testDownloadedNamesStayInThePreviewDirectoryAndKeepTheFileType() {
        XCTAssertEqual(LocalAsset.filename("../../images/screenshot", mime: "image/png"), "screenshot.png")
        XCTAssertEqual(LocalAsset.filename("..\\..\\report.pdf", mime: nil), "report.pdf")
        XCTAssertEqual(LocalAsset.filename("..", mime: nil), "Attachment")
    }
}
