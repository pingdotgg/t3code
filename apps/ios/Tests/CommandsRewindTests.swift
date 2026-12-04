import XCTest
@testable import T3Code

final class CommandsRewindTests: XCTestCase {
    private func fixture() throws -> ThreadDetail {
        let messages: [JSON] = [
            ["id": "inherited", "threadId": "parent", "runId": "parent-run", "type": "user_message", "inputIntent": "turn_start"],
            ["id": "first", "threadId": "t", "runId": "a", "type": "user_message", "inputIntent": "turn_start", "text": "Start"],
            ["id": "steer", "threadId": "t", "runId": "a", "type": "user_message", "inputIntent": "steer", "text": "Wait"],
            ["id": "last", "threadId": "t", "runId": "d", "type": "user_message", "inputIntent": "queued_turn",
             "text": .string(ChatTurn.attachmentPrompt), "attachments": [["id": "asset", "name": "photo.png"]]]
        ]
        let projection: JSON = [
            "thread": ["id": "t", "projectId": "p", "activeProviderThreadId": "provider", "worktreePath": "/checkout"],
            "providerThreads": [["id": "provider", "providerSessionId": "session"]],
            "providerSessions": [["id": "session"]],
            "visibleTurnItems": .array(messages.map { ["item": $0] }),
            "runs": [
                ["id": "a", "ordinal": 1, "status": "completed"],
                ["id": "b", "ordinal": 2, "status": "rolled_back"],
                ["id": "d", "ordinal": 4, "status": "completed"]
            ],
            "checkpointScopes": [["id": "root"], ["id": "repo", "repositoryPath": "/repo"]],
            "checkpoints": [
                ["id": "start", "threadId": "t", "scopeId": "root", "ordinalWithinScope": 0, "status": "missing"],
                ["id": "previous", "threadId": "t", "scopeId": "root", "runId": "a", "appRunOrdinal": 1, "status": "error"],
                ["id": "stale", "threadId": "t", "scopeId": "root", "runId": "b", "appRunOrdinal": 2, "status": "stale"],
                ["id": "repo-start", "threadId": "t", "scopeId": "repo", "ordinalWithinScope": 0, "status": "ready"]
            ]
        ]
        return try ThreadProjection(snapshot: ["snapshotSequence": 1, "projection": projection]).detail
    }

    func testRewindsToThePreviousVisibleRunAndNeverAcrossUnloadedHistory() throws {
        var detail = try fixture()
        let first = detail.items[1]
        let last = detail.items[3]
        XCTAssertNil(RewindTarget(detail.items[0], detail: detail, catalog: nil))
        XCTAssertNil(RewindTarget(detail.items[2], detail: detail, catalog: nil))
        XCTAssertEqual(RewindTarget(first, detail: detail, catalog: nil)?.checkpointID, "start")
        XCTAssertEqual(RewindTarget(last, detail: detail, catalog: nil)?.checkpointID, "previous")
        XCTAssertTrue(last.text.isEmpty)
        XCTAssertEqual(last.attachments.first?["id"], "asset")
        detail.hasMoreHistory = true
        XCTAssertNil(RewindTarget(first, detail: detail, catalog: nil))
        XCTAssertEqual(RewindTarget(last, detail: detail, catalog: nil)?.checkpointID, "previous")
        detail.rewindRuns["b"]?["status"] = "completed"
        XCTAssertNil(RewindTarget(last, detail: detail, catalog: nil))
        detail.rewindRuns["b"]?["status"] = "rolled_back"
        detail.checkpoints[1]["status"] = "stale"
        XCTAssertNil(RewindTarget(last, detail: detail, catalog: nil))
    }

    func testRepositoryBaselineCannotSkipAnUnrecordedChange() throws {
        var detail = try fixture()
        let target = try XCTUnwrap(RewindTarget(detail.items[1], detail: detail, catalog: nil))
        detail.checkpoints.removeLast()
        detail.checkpoints.append(["threadId": "t", "scopeId": "repo", "ordinalWithinScope": 3, "status": "ready"])
        XCTAssertTrue(target.hasRepositorySnapshot(in: detail))
        detail.checkpoints.append(["threadId": "t", "scopeId": "repo", "ordinalWithinScope": 2, "status": "error", "runId": "b"])
        XCTAssertFalse(target.hasRepositorySnapshot(in: detail))
    }

    func testRewindWaitsForCommitAndReportsOnlyThisRequestsFailureOrSkippedFiles() throws {
        var detail = try fixture()
        let target = try XCTUnwrap(RewindTarget(detail.items[1], detail: detail, catalog: nil))
        detail.thread.raw["rollbackRequestId"] = "request"
        detail.thread.raw["rollbackFailure"] = ["requestId": "old", "message": "Old error"]
        detail.rewindRuns["a"]?["status"] = "rolled_back"
        XCTAssertNil(try target.completion(in: detail, requestID: "request"))
        detail.thread.raw["rollbackFailure"] = ["requestId": "request", "message": "Provider refused"]
        XCTAssertThrowsError(try target.completion(in: detail, requestID: "request")) {
            XCTAssertEqual($0.localizedDescription, "Provider refused")
        }
        detail.thread.raw["rollbackFailure"] = .null
        detail.thread.raw["rollbackUnrestored"] = ["requestId": "request", "repositories": ["docs"]]
        detail.rewindRuns["d"]?["status"] = "rolled_back"
        XCTAssertEqual(try target.completion(in: detail, requestID: "request"), ["docs"])
        XCTAssertNil(try target.completion(in: detail, requestID: "other"))
    }
}
