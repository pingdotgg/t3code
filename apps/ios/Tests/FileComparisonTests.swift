import XCTest

@testable import T3Code

final class FileComparisonTests: XCTestCase {
    func testEachChangeNeedsAChoiceAndCanBeRevisedBeforeApplying() {
        let diff = FileComparison(server: "head\nserver\nmiddle\nnew test\n", draft: "head\ndraft\nmiddle\nmy test\n")
        XCTAssertEqual(diff.changes.count, 2)
        XCTAssertNil(diff.merge([.server, nil]))
        XCTAssertEqual(diff.merge([.server, .both]), "head\nserver\nmiddle\nmy test\nnew test\n")
        XCTAssertEqual(diff.merge([.draft, .server]), "head\ndraft\nmiddle\nnew test\n")
    }

    func testInsertionAndDeletionCanBeKeptOrDroppedIndependently() {
        let diff = FileComparison(server: "added\nshared\n", draft: "shared\nremoved\n")
        XCTAssertEqual(diff.changes.count, 2)
        XCTAssertEqual(diff.merge([.server, .server]), "added\nshared\n")
        XCTAssertEqual(diff.merge([.draft, .draft]), "shared\nremoved\n")
        XCTAssertEqual(diff.merge([.server, .draft]), "added\nshared\nremoved\n")
        XCTAssertEqual(diff.merge([.draft, .server]), "shared\n")
        XCTAssertEqual(FileComparison(server: "", draft: "a\n").merge([.server]), "")
        XCTAssertEqual(FileComparison(server: "a", draft: "").merge([.server]), "a")
    }

    func testCopiedAndMergedLinesPreserveOriginalBytesAndMissingFinalNewline() throws {
        let server = "same\r\ncafé\r\n\r\nend"
        let draft = "same\r\ncafe\u{301}\r\n\r\nend\n"
        let diff = FileComparison(server: server, draft: draft)
        XCTAssertEqual(diff.changes.count, 2)
        XCTAssertEqual(Array(diff.server[1].text.utf8), Array("café\r\n".utf8))
        XCTAssertEqual(Array(try XCTUnwrap(diff.merge([.server, .server])).utf8), Array(server.utf8))
        XCTAssertEqual(Array(try XCTUnwrap(diff.merge([.draft, .draft])).utf8), Array(draft.utf8))
        let both = FileComparison(server: "same\r\nserver", draft: "same\r\ndraft")
        let change = try XCTUnwrap(both.changes.first)
        let preview = try XCTUnwrap(both.combined(change))
        XCTAssertEqual(preview.map(\.text), ["draft\r\n", "server"])
        XCTAssertEqual(both.merge([.both]), "same\r\ndraft\r\nserver")
    }

    func testLargeReplacementKeepsTheUnchangedEndsOnce() {
        let body = String(repeating: "line\n", count: 2_100)
        let diff = FileComparison(server: "start\n" + body + "end", draft: "start\nnew\nend")
        XCTAssertEqual(diff.changes.count, 1)
        XCTAssertEqual(diff.merge([.both]), "start\nnew\n" + body + "end")
    }

    func testDistantChangesKeepTheSharedMiddleOnceEvenWhenLineNumbersShift() throws {
        let middle = String(repeating: "same\r\n", count: 2_100)
        let server = "head\nserver\n" + middle + "their end"
        let draft = "head\nfirst\nsecond\n" + middle + "my end"
        let diff = FileComparison(server: server, draft: draft)
        XCTAssertEqual(diff.changes.count, 2)
        XCTAssertEqual(diff.merge([.server, .draft]), "head\nserver\n" + middle + "my end")
        let expected = "head\nfirst\nsecond\nserver\n" + middle + "my end\r\ntheir end"
        XCTAssertTrue(try XCTUnwrap(diff.merge([.both, .both])).utf8.elementsEqual(expected.utf8))
    }

    func testCoarseReplacementWithSharedLinesRejectsKeepBoth() {
        let server = String(repeating: "old\nshared\n", count: 1_100) + "old"
        let draft = String(repeating: "new\nshared\n", count: 1_100) + "new"
        let diff = FileComparison(server: server, draft: draft)
        XCTAssertEqual(diff.changes.count, 1)
        XCTAssertFalse(diff.changes.contains(where: \.canKeepBoth))
        XCTAssertNil(diff.merge([.both]))
        XCTAssertEqual(diff.merge([.draft]), draft)
        XCTAssertEqual(diff.merge([.server]), server)
    }

    func testUnconfirmedSaveOmitsTemporaryStatusButKeepsActionableErrors() {
        let reconnecting = String(localized: "Reconnecting…")
        let retry = WorkspaceDocument.saveFailure(RPCError(reconnecting), attemptedWrite: true)
        XCTAssertFalse(retry.contains(reconnecting))
        XCTAssertEqual(WorkspaceDocument.saveFailure(RPCError(reconnecting), attemptedWrite: false),
                       String(localized: "Offline. Reconnect to save on the server."))
        let certificate = RPCError("Check the certificate")
        XCTAssertTrue(WorkspaceDocument.saveFailure(certificate, attemptedWrite: true).contains(certificate.message))
        let denied = RPCError("Permission denied", detail: ["_tag": "ProjectWriteFileError"])
        XCTAssertTrue(WorkspaceDocument.saveFailure(denied, attemptedWrite: true).contains(denied.message))
        let failed = RPCError("Failed to write main.swift in /private/checkout", detail: [
            "_tag": "ProjectWriteFileError", "failure": "operation_failed", "cwd": "/private/checkout",
        ])
        XCTAssertEqual(WorkspaceDocument.saveFailure(failed, attemptedWrite: true), retry)
    }
}
