import XCTest
@testable import T3Code

final class CommandsHistoryTests: XCTestCase {
    func testForkUsesTheInheritedReplyAndRechecksItsOwnProviderSession() throws {
        let reply: JSON = ["id": "reply", "type": "assistant_message", "threadId": "parent", "runId": "old",
                           "status": "completed", "providerThreadId": "original"]
        let projection: JSON = [
            "thread": ["id": "child", "projectId": "p", "activeProviderThreadId": "current"],
            "visibleTurnItems": [["item": reply]],
            "providerThreads": [
                ["id": "original", "providerSessionId": "s"],
                ["id": "current", "providerSessionId": "other"]
            ],
            "providerSessions": [["id": "other", "capabilities": ["threads": ["canForkThread": false]]]]
        ]
        let state = try ThreadProjection(snapshot: ["snapshotSequence": 1, "projection": projection])
        let item = try XCTUnwrap(state.detail.items.first)
        let inherited = try XCTUnwrap(ReplyFork(item, detail: state.detail))
        let command = ChatCommands.forkCommand(threadID: inherited.threadID, targetID: "new",
                                               sideChat: false, runID: inherited.runID)
        XCTAssertEqual(command["sourceThreadId"], "parent")
        XCTAssertEqual(command["sourcePoint"], ["type": "run", "runId": "old"])
        let side = ChatCommands.forkCommand(threadID: "child", targetID: "side", sideChat: true, runID: nil)
        XCTAssertEqual(side["sourcePoint"], ["type": "latest_stable"])

        func update(_ sequence: JSON, _ capabilities: JSON) throws -> Bool {
            try state.apply(["sequence": sequence, "event": [
                "type": "provider-session.updated", "threadId": "child",
                "payload": ["id": "s", "capabilities": capabilities]
            ]])
        }
        var native: JSON = ["threads": ["canForkThread": true, "canForkFromTurn": true],
                            "identity": ["nativeThreadIds": "strong"]]
        _ = try update(2, native)
        XCTAssertNotNil(ReplyFork(item, detail: state.detail))
        native["identity"]["nativeThreadIds"] = "weak"
        XCTAssertTrue(try update(3, native))
        XCTAssertNil(ReplyFork(item, detail: state.detail))
        XCTAssertTrue(try update(4, ["context": ["supportsFullThreadHandoff": true]]))
        XCTAssertNotNil(ReplyFork(item, detail: state.detail))
    }

    func testForkRequiresALiveCompletedReplyAndAFinishedSourceRun() {
        let reply = TimelineItem(id: "reply", kind: .assistant, text: "Done",
                                 raw: ["type": "assistant_message", "threadId": "t"], runId: "r")
        let tool = TimelineItem(id: "tool", kind: .assistant, text: "Result",
                                raw: ["type": "dynamic_tool", "threadId": "t"], runId: "r")
        let partial = TimelineItem(id: "partial", kind: .assistant, text: "Still working", status: "running",
                                   raw: ["type": "assistant_message", "threadId": "t"], runId: "r")
        var detail = ThreadDetail(thread: ThreadSummary(id: "t", projectId: "p", title: "Chat", isRunning: true),
                                  items: [reply, tool, partial])
        detail.rewindRuns["r"] = ["status": "running"]
        XCTAssertNil(ReplyFork(reply, detail: detail))
        detail.rewindRuns["r"] = ["status": "waiting"]
        XCTAssertNotNil(ReplyFork(reply, detail: detail))
        XCTAssertNil(ReplyFork(tool, detail: detail))
        XCTAssertNil(ReplyFork(partial, detail: detail))
        detail.isCached = true
        XCTAssertNil(ReplyFork(reply, detail: detail))
        detail.isCached = false
        detail.items.removeAll()
        XCTAssertNil(ReplyFork(reply, detail: detail))
    }

    func testRewindNeedsAPredecessorInTheSameLoadedRange() {
        func prompt(_ id: String, _ ordinal: JSON) -> TimelineItem {
            TimelineItem(id: id, kind: .user, text: id,
                         raw: ["threadId": "t", "inputIntent": "turn_start", "ordinal": ordinal], runId: id)
        }
        let first = prompt("a", 10)
        let next = prompt("b", 100)
        let last = prompt("c", 110)
        var detail = ThreadDetail(thread: ThreadSummary(id: "t", projectId: "p", title: "Chat"),
                                  items: [first, next, last])
        detail.checkpoints = [
            ["id": "start", "threadId": "t", "scopeId": "s", "ordinalWithinScope": 0, "status": "ready"],
            ["id": "one", "threadId": "t", "scopeId": "s", "runId": "a", "appRunOrdinal": 1, "status": "ready"],
            ["id": "two", "threadId": "t", "scopeId": "s", "runId": "b", "appRunOrdinal": 9, "status": "ready"]
        ]
        // Paged runs may have no run record. The row at the seam can disappear independently.
        detail.rewindRuns = ["c": ["id": "c", "ordinal": 10, "status": "completed"]]
        detail.historyGaps = [HistoryGap(seamItemID: "removed", cursor: "older", ordinal: 90, afterOrdinal: 10)]
        func checkpoint(_ item: TimelineItem) -> String? {
            RewindTarget(item, detail: detail, catalog: nil)?.checkpointID
        }
        XCTAssertEqual(checkpoint(first), "start")
        XCTAssertNil(checkpoint(next))
        XCTAssertEqual(checkpoint(last), "two")
        detail.items.removeFirst()
        XCTAssertNil(checkpoint(next))
        detail.items.insert(first, at: 0)
        detail.historyGaps.removeAll()
        XCTAssertEqual(checkpoint(next), "one")
    }
}
