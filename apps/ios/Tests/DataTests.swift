import XCTest
@testable import T3Code

final class DataTests: XCTestCase {
    private let thread: JSON = ["id": "t", "projectId": "p", "title": "Thread"]
    private let running: JSON = ["id": "r", "ordinal": 2, "status": "running", "userMessageId": "m"]
    private let prompt: JSON = [
        "type": "user_message", "id": "question", "threadId": "t", "runId": "r", "ordinal": 2, "text": "Hello"
    ]
    private let reply: JSON = [
        "type": "assistant_message", "id": "answer", "threadId": "t", "runId": "r", "ordinal": 3,
        "text": "Hi", "status": "running", "streaming": true
    ]

    private func snapshot() -> JSON {
        [
            "kind": "snapshot", "snapshotSequence": 10, "hasMoreHistory": true, "historyCursor": "before",
            "latestLocalTurnOrdinal": 3, "turnItemsOmitLocalVisible": true,
            "projection": [
                "thread": thread, "runs": [running], "turnItems": [],
                "visibleTurnItems": [["item": prompt], ["item": reply]]
            ]
        ]
    }

    private func update(_ sequence: Int, _ type: String, _ payload: JSON) -> JSON {
        ["kind": "event", "sequence": .number(Double(sequence)),
         "event": ["threadId": "t", "type": .string(type), "payload": payload]]
    }

    func testResumedThreadWaitsForItsOwnCompletionEvenWhenReplayIsEmpty() throws {
        let first = RPCSubscription(requestID: 1, socketID: 1)
        let resumed = RPCSubscription(requestID: 1, socketID: 2)
        let state = try ThreadProjection(snapshot: snapshot(), subscription: first)
        XCTAssertEqual(state.detail.subscription, first)

        try state.apply(update(11, "thread.updated", thread), from: resumed)
        XCTAssertNil(state.detail.subscription)
        let ready: JSON = ["kind": "synchronized"]
        XCTAssertTrue(try state.apply(ready, from: resumed))
        XCTAssertEqual(state.detail.subscription, resumed)

        state.endSubscription()
        XCTAssertNil(state.detail.subscription)
        let reopened = RPCSubscription(requestID: 2, socketID: 2)
        XCTAssertTrue(try state.apply(ready, from: reopened))
        XCTAssertEqual(state.detail.subscription, reopened)
    }

    func testCompactIDsExpandOnlyRecordFieldsAndUseEachPagesOwnTable() throws {
        var input = snapshot()
        input["ids"] = ["t", "p", "tool", "r"]
        input["projection"]["thread"] = ["id": 0, "projectId": 1, "handoffIds": [2, 3]]
        input["projection"]["visibleTurnItems"] = [["sourceItemId": 2, "item": [
            "id": 2, "type": "dynamic_tool", "threadId": 0, "runId": 3, "input": ["id": 70, "teamIds": [0]]
        ]]]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertEqual(state.detail.thread.raw["handoffIds"], ["tool", "r"])
        XCTAssertEqual(state.detail.items.first?.runId, "r")
        XCTAssertEqual(state.detail.items.first?.raw["input"], ["id": 70, "teamIds": [0]])
        try state.prepend([
            "ids": ["older", "parent"], "hasMoreHistory": false,
            "items": [["item": ["id": 0, "type": "user_message", "threadId": 1, "text": "Earlier"]]]
        ], requestedCursor: "before")
        XCTAssertEqual(state.detail.items.map(\.id), ["older", "tool"])
        XCTAssertEqual(state.sourceThreadID(of: "older"), "parent")
        input["ids"] = []
        XCTAssertThrowsError(try ThreadProjection(snapshot: input))
    }

    func testCompactBodiesUseTheLatestDeliveredRecord() throws {
        var input = snapshot()
        var compact = reply
        compact["text"] = ""
        compact["textOmitted"] = true
        compact["messageId"] = "a"
        input["projection"]["messages"] = [["id": "a", "role": "assistant", "text": "First"]]
        input["projection"]["visibleTurnItems"] = [["item": compact]]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertEqual(state.detail.items.first?.text, "First")
        try state.apply(update(11, "message.updated", ["id": "a", "role": "assistant", "text": "First and second"]))
        try state.apply(update(12, "turn-item.updated", compact))
        XCTAssertEqual(state.detail.items.first?.text, "First and second")
        XCTAssertEqual(state.detail.items.first?.raw["textOmitted"], .null)

        try state.apply(update(13, "subagent.updated", ["id": "s", "prompt": "Find it"]))
        try state.apply(update(14, "subagent.updated", ["id": "s", "promptOmitted": true, "prompt": ""]))
        try state.apply(update(15, "turn-item.updated", [
            "id": "tool", "type": "subagent", "subagentId": "s", "promptOmitted": true, "ordinal": 4
        ]))
        XCTAssertEqual(state.detail.items.last?.text, "Find it")
    }

    func testMirroredDeltasAdvanceBothRecordsOnlyWhenTheUTF16OffsetsMatch() throws {
        var input = snapshot()
        var answer = reply
        answer["messageId"] = "a"
        answer["text"] = "🧩"
        input["projection"]["visibleTurnItems"] = [["item": answer]]
        input["projection"]["messages"] = [["id": "a", "role": "assistant", "streaming": true, "text": "🧩"]]
        let state = try ThreadProjection(snapshot: input)
        var delta: JSON = [
            "kind": "text-delta", "sequence": 12, "offset": 2, "target": "message", "id": "a",
            "mirrorItemId": "answer", "chunk": " done", "occurredAt": "2026-01-01T00:00:00.000Z", "done": true
        ]
        try state.apply(update(11, "message.updated", ["id": "a", "streaming": true, "text": "stale"]))
        XCTAssertThrowsError(try state.apply(delta))
        XCTAssertEqual(state.sequence, 11)
        XCTAssertEqual(state.detail.items.first?.text, "🧩")
        try state.apply(update(12, "message.updated", ["id": "a", "streaming": true, "text": "🧩"]))
        delta["sequence"] = 14
        XCTAssertTrue(try state.apply(delta))
        XCTAssertFalse(try state.apply(delta))
        XCTAssertEqual(state.detail.items.first?.text, "🧩 done")
        XCTAssertEqual(state.detail.items.first?.status, "completed")
        answer["textOmitted"] = true
        answer["text"] = ""
        answer["status"] = "completed"
        answer["streaming"] = false
        try state.apply(update(15, "turn-item.updated", answer))
        XCTAssertEqual(state.detail.items.first?.text, "🧩 done")
    }

    func testStreamReplacesOnlyChangedRowAndHistoryCannotOverwriteIt() throws {
        let state = try ThreadProjection(snapshot: snapshot())
        let before = state.detail
        var finished = reply
        finished["text"] = "Hi again"
        finished["streaming"] = false
        finished["status"] = "completed"
        XCTAssertTrue(try state.apply(update(12, "turn-item.updated", finished)))
        XCTAssertFalse(try state.apply(update(11, "turn-item.updated", reply)))
        XCTAssertTrue(before.items[0] === state.detail.items[0])
        XCTAssertNotEqual(before.items[1].revision, state.detail.items[1].revision)
        XCTAssertEqual(before.timelineOrder, state.detail.timelineOrder)
        XCTAssertEqual(before.items[1].text, "Hi")
        XCTAssertFalse(state.detail.items[1].isStreaming)

        let earlier: JSON = ["type": "user_message", "id": "older", "threadId": "t", "ordinal": 1]
        XCTAssertFalse(try state.apply(update(13, "turn-item.updated", earlier)))
        let page: JSON = [
            "items": [["item": earlier], ["item": prompt], ["item": reply]], "hasMoreHistory": false
        ]
        try state.prepend(page, requestedCursor: "stale")
        XCTAssertEqual(state.detail.items.count, 2)
        try state.prepend(page, requestedCursor: "before")
        XCTAssertEqual(state.detail.items.map(\.id), ["older", "question", "answer"])
        XCTAssertNotEqual(before.timelineOrder, state.detail.timelineOrder)
        XCTAssertEqual(before.timelineSnapshot, state.detail.timelineSnapshot)
        XCTAssertEqual(state.detail.items.last?.text, "Hi again")
        XCTAssertFalse(state.detail.hasMoreHistory)
    }

    private func row(_ ordinal: Int, thread: String = "t", type: String = "user_message") -> JSON {
        ["id": .string("\(thread)-\(ordinal)"), "ordinal": .number(Double(ordinal)),
         "threadId": .string(thread), "type": .string(type), "text": "Original"]
    }

    private func history(_ items: [JSON], before: String? = nil, detached: Bool = false) -> JSON {
        ["items": .array(items.map { ["item": $0] }), "nextCursor": before.map(JSON.string) ?? .null,
         "hasMoreHistory": .bool(before != nil), "detached": .bool(detached)]
    }

    private func window(_ items: [JSON], before: String? = nil) throws -> ThreadProjection {
        var input = snapshot()
        input["projection"]["visibleTurnItems"] = history(items)["items"]
        input["latestLocalTurnOrdinal"] = items.last?["ordinal"] ?? .null
        input["historyCursor"] = before.map(JSON.string) ?? .null
        input["hasMoreHistory"] = .bool(before != nil)
        return try ThreadProjection(snapshot: input)
    }

    func testHistoryRequestsDistinguishJumpsFromDeferredWorkAndEscapeIDs() throws {
        func query(_ path: String) throws -> [String: String] {
            let url = try XCTUnwrap(URLComponents(string: path))
            XCTAssertEqual(url.percentEncodedPath, "/api/orchestration/threads/one%2Ftwo/history")
            return Dictionary(uniqueKeysWithValues: (url.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        }
        let jump = try WorkspaceData.historyPath("one/two", cursor: "x&y", throughEntryID: "m#3", workAnchor: nil)
        XCTAssertEqual(try query(jump), ["compactIds": "1", "cursor": "x&y", "throughEntryId": "m#3",
                                         "detach": "1", "deferWork": "1"])
        let work = try WorkspaceData.historyPath("one/two", cursor: "x&y", throughEntryID: nil, workAnchor: "a?4")
        XCTAssertEqual(try query(work), ["compactIds": "1", "cursor": "x&y", "throughEntryId": "a?4", "view": "work"])
    }

    func testContiguousForkJumpFollowsPagesUntilMessageAndRejectsStuckCursor() throws {
        let state = try window([row(0)], before: "top")
        let earlier = history([row(90, thread: "parent")], before: "next")
        XCTAssertEqual(try state.prepend(earlier, requestedCursor: "top", throughEntryID: "message"), "next")
        XCTAssertThrowsError(try state.prepend(earlier, requestedCursor: "next", throughEntryID: "message"))
        var target = row(40, thread: "parent")
        target["messageId"] = "message"
        let reached = history([target, row(90, thread: "parent")], before: "older")
        XCTAssertNil(try state.prepend(reached, requestedCursor: "next", throughEntryID: "message"))
        XCTAssertEqual(state.detail.items.map(\.id), ["parent-40", "parent-90", "t-0"])
        XCTAssertEqual(state.detail.historyCursor, "older")
        XCTAssertTrue(state.detail.historyGaps.isEmpty)
    }

    func testDetachedJumpSplitsGapsAndFillCanOverlapSeveralWindows() throws {
        let stop = row(1, type: "run_interrupt_request")
        let state = try window([stop, row(90)], before: "90")
        try state.prepend(history([row(10), row(19)], before: "10", detached: true), requestedCursor: "90")
        XCTAssertEqual(state.cursor, "10")
        XCTAssertTrue(state.detail.hasMoreHistory)
        XCTAssertEqual(state.historyCursor(throughEntryID: "t-50"), "90")
        try state.prepend(history([stop, row(50), row(59)], before: "50", detached: true), requestedCursor: "90")
        XCTAssertEqual(state.detail.historyGaps.map(\.seamItemID), ["t-50", "t-90"])
        XCTAssertEqual(state.detail.historyGaps.map(\.afterOrdinal), [19, 59])
        XCTAssertEqual(state.historyCursor(gapBefore: "t-50"), "50")
        XCTAssertNil(state.historyCursor(gapBefore: "gone"))

        try state.prepend(history([row(75)], before: "75"), requestedCursor: "90")
        XCTAssertEqual(state.detail.historyGaps.map(\.cursor), ["50", "75"])
        var edited = row(40)
        edited["text"] = "Live"
        XCTAssertFalse(try state.apply(update(11, "turn-item.updated", edited)))
        try state.prepend(history([row(5), row(10), row(19), row(40), row(50), row(59)], before: "5"),
                          requestedCursor: "75")
        XCTAssertEqual(state.detail.items.map(\.id), ["t-1", "t-5", "t-10", "t-19", "t-40", "t-50", "t-59", "t-75", "t-90"])
        XCTAssertEqual(state.detail.items.first { $0.id == "t-40" }?.text, "Live")
        XCTAssertTrue(state.detail.historyGaps.isEmpty)
        XCTAssertEqual(state.cursor, "5")
    }

    func testJumpFromGapAfterTopIsCompleteAndCacheOnlySavesLatestWindow() async throws {
        var seam = row(90)
        seam["runId"] = "r"
        let state = try window([seam, row(91)], before: "90")
        try state.prepend(history([row(0)], detached: true), requestedCursor: "90")
        XCTAssertFalse(state.detail.hasMoreHistory)
        XCTAssertNil(state.historyCursor())
        XCTAssertEqual(state.historyCursor(throughEntryID: "t-50"), "90")
        try state.prepend(history([row(50)], before: "50", detached: true), requestedCursor: "90")
        XCTAssertEqual(state.detail.historyGaps.map(\.cursor), ["50", "90"])
        try state.apply(update(11, "run.updated", ["id": "r", "status": "rolled_back"]))
        try state.prepend(history([row(91)], before: "moved"), requestedCursor: "90")
        XCTAssertEqual(state.detail.historyGaps.last?.ordinal, 90)
        XCTAssertEqual(state.historyCursor(gapBefore: "t-90"), "moved")
        let root = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = WorkspaceCache(root: root)
        let owner = WorkspaceCache.Owner("env")
        await cache.save(.thread(state.detail), owner: owner)
        let saved = await cache.thread("t", owner: owner)
        XCTAssertEqual(saved?.items.map(\.id), ["t-91"])
        XCTAssertEqual(saved?.historyGaps, [])
    }

    func testDeferredWorkPagesStayInTheirSourceAndKeepLiveEditsAndIndependentCursors() throws {
        var anchor = row(10, thread: "parent", type: "command_execution")
        anchor["deferredWork"] = ["cursor": "work", "itemCount": 3, "lastOrdinal": 14]
        let state = try window([anchor, row(12, thread: "parent"), row(0)], before: "top")
        XCTAssertEqual(state.historyCursor(workAnchor: "parent-10"), "work")
        let partial = history([row(9, thread: "parent"), row(14, thread: "parent"), row(15, thread: "parent"),
                               row(13)], before: "more")
        try state.prepend(partial, requestedCursor: "work", workAnchor: "parent-10")
        XCTAssertEqual(state.detail.items.map(\.id), ["parent-10", "parent-12", "parent-14", "t-0"])
        XCTAssertEqual(state.detail.items.first?.raw["deferredWork"]["itemCount"], 3)
        XCTAssertEqual(state.historyCursor(workAnchor: "parent-10"), "more")
        try state.prepend(history([]), requestedCursor: "work", workAnchor: "parent-10")
        XCTAssertEqual(state.historyCursor(workAnchor: "parent-10"), "more")
        try state.prepend(history([anchor, row(11, thread: "parent")]), requestedCursor: "more", workAnchor: "parent-10")
        XCTAssertEqual(state.detail.items.map(\.id), ["parent-10", "parent-11", "parent-12", "parent-14", "t-0"])
        XCTAssertNil(state.detail.items.first?.raw.object?["deferredWork"])
        XCTAssertEqual(state.cursor, "top")
        try state.prepend(history([anchor]), requestedCursor: "top")
        XCTAssertNil(state.historyCursor(workAnchor: "parent-10"))

        var local = row(0, type: "command_execution")
        local["deferredWork"] = anchor["deferredWork"]
        let live = try window([local])
        var edit = row(0, type: "command_execution")
        edit["input"] = "edited"
        try live.apply(update(11, "turn-item.updated", edit))
        XCTAssertEqual(live.historyCursor(workAnchor: "t-0"), "work")
        let order = live.detail.timelineOrder
        try live.prepend(history([local]), requestedCursor: "work", workAnchor: "t-0")
        XCTAssertNotEqual(live.detail.timelineOrder, order)
        XCTAssertEqual(live.detail.items.first?.text, "edited")
        XCTAssertNil(live.historyCursor(workAnchor: "t-0"))
        XCTAssertFalse(live.detail.hasMoreHistory)
    }

    func testSteeringCanWaitForStartupThenFollowsOnlyTheActiveProviderTurn() throws {
        var input = snapshot()
        input["projection"]["providerSessions"] = [["id": "s", "capabilities": ["turns": ["supportsActiveSteering": true]]]]
        let state = try ThreadProjection(snapshot: input)
        var run = running
        run["activeAttemptId"] = "current"
        for (index, status) in ["preparing", "starting", "running"].enumerated() {
            run["status"] = .string(status)
            try state.apply(update(11 + index, "run.updated", run))
            XCTAssertEqual(state.detail.supportsSteer, status != "running")
        }
        try state.apply(update(14, "provider-turn.updated", ["id": "old", "status": "running", "runAttemptId": "other"]))
        XCTAssertFalse(state.detail.supportsSteer)
        try state.apply(update(15, "provider-turn.updated", ["id": "now", "status": "running", "runAttemptId": "current"]))
        XCTAssertTrue(state.detail.supportsSteer)
        run["status"] = "waiting"
        try state.apply(update(16, "run.updated", run))
        XCTAssertFalse(state.detail.supportsSteer)
    }

    func testCompletedToolInvalidatesVisibilityWithoutChangingRowOrder() throws {
        let state = try ThreadProjection(snapshot: snapshot())
        var tool: JSON = ["id": "tool", "type": "command_execution", "threadId": "t", "ordinal": 4, "status": "running"]
        try state.apply(update(11, "turn-item.updated", tool))
        let old = state.detail
        tool["status"] = "completed"
        try state.apply(update(12, "turn-item.updated", tool))
        XCTAssertEqual(state.detail.timelineOrder, old.timelineOrder)
        let revision = state.detail.visibilityRevision
        XCTAssertTrue(revision.changed(from: old.visibilityRevision, in: .hideSuccessful))
        for mode in [ToolVisibility.showAll, .hideAll, .zen] {
            XCTAssertFalse(revision.changed(from: old.visibilityRevision, in: mode))
        }
        tool["status"] = "failed"
        try state.apply(update(13, "turn-item.updated", tool))
        XCTAssertTrue(state.detail.visibilityRevision.changed(from: revision, in: .hideSuccessful))
        XCTAssertFalse(state.detail.visibilityRevision.changed(from: revision, in: .zen))
    }

    func testQueuedInputBecomesVisibleInOrdinalOrderAndRollbackRemovesIt() throws {
        let state = try ThreadProjection(snapshot: snapshot())
        let order = state.detail.timelineOrder
        var queued: JSON = ["id": "queued", "ordinal": 3, "status": "queued"]
        let item: JSON = [
            "id": "q", "threadId": "t", "type": "user_message", "ordinal": 4, "runId": "queued",
            "inputIntent": "queued_turn", "text": "Follow up"
        ]
        try state.apply(update(11, "run.created", queued))
        try state.apply(update(12, "turn-item.updated", item))
        XCTAssertEqual(state.detail.queuedItems, [item])
        XCTAssertEqual(state.detail.items.map(\.id), ["question", "answer"])
        XCTAssertEqual(state.detail.thread.activeRunId, "r")
        queued["status"] = "running"
        try state.apply(update(13, "run.updated", queued))
        XCTAssertTrue(state.detail.queuedItems.isEmpty)
        XCTAssertEqual(state.detail.items.map(\.id), ["question", "answer", "q"])
        XCTAssertEqual(state.detail.timelineOrder, order)
        XCTAssertEqual(state.detail.thread.activeRunId, "queued")
        queued["status"] = "rolled_back"
        try state.apply(update(14, "run.updated", queued))
        XCTAssertEqual(state.detail.items.map(\.id), ["question", "answer"])
        XCTAssertNotEqual(state.detail.timelineOrder, order)
    }

    func testTimelineInvalidatesGroupingWhenAnItemMovesOrChangesKind() throws {
        let state = try ThreadProjection(snapshot: snapshot())
        var changed = reply
        let initial = state.detail.timelineOrder
        changed["type"] = "reasoning"
        try state.apply(update(11, "turn-item.updated", changed))
        XCTAssertNotEqual(state.detail.timelineOrder, initial)
        let regrouped = state.detail.timelineOrder
        changed["ordinal"] = 1
        try state.apply(update(12, "turn-item.updated", changed))
        XCTAssertNotEqual(state.detail.timelineOrder, regrouped)
        XCTAssertEqual(state.detail.items.map(\.id), ["answer", "question"])
    }

    func testActiveChildRefreshesOnReopenAndStalePageCannotReopenIt() throws {
        var input = snapshot()
        let active: JSON = ["id": "s", "prompt": "Read files", "status": "running"]
        input["projection"]["subagents"] = [active]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertNil(state.resumeSequence)
        try state.apply(update(11, "subagent.updated", [
            "id": "s", "status": "completed", "promptOmitted": true, "result": "Done"
        ]))
        try state.prepend([
            "items": [], "hasMoreHistory": false,
            "subagents": [["id": "earlier", "status": "completed"], active]
        ], requestedCursor: "before")
        XCTAssertEqual(state.resumeSequence, 11)
        XCTAssertEqual(state.detail.subagents.map { $0["id"] }, ["earlier", "s"])
        XCTAssertEqual(state.detail.subagents.last?["prompt"], "Read files")
        XCTAssertEqual(state.detail.subagents.last?["result"], "Done")
    }

    func testShellTasksOverrideProviderFallbackAfterRunSettles() throws {
        var input = snapshot()
        let task: JSON = ["taskId": "native", "kind": "subagent", "childThreadId": "child"]
        input["projection"]["providerThreads"] = [[
            "id": "provider", "providerInstanceId": "instance", "pendingBackgroundTasks": [task, task]
        ]]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertTrue(state.detail.backgroundTasks.isEmpty)
        try state.apply(update(11, "run.updated", ["id": "r", "ordinal": 2, "status": "completed"]))
        XCTAssertEqual(state.detail.backgroundTasks.count, 1)
        XCTAssertEqual(state.detail.backgroundTasks.first?["providerInstanceId"], "instance")
        XCTAssertTrue(state.setShellTasks([]))
        XCTAssertTrue(state.detail.backgroundTasks.isEmpty)
        let monitor: JSON = ["taskId": "watch", "kind": "monitor"]
        XCTAssertTrue(state.setShellTasks([monitor]))
        XCTAssertEqual(state.detail.backgroundTasks, [monitor])
        try state.apply(update(12, "run.created", ["id": "next", "ordinal": 3, "status": "running"]))
        XCTAssertTrue(state.detail.backgroundTasks.isEmpty)
    }

    func testResolvedApprovalUpdatesInPlaceAndReopeningDropsTheOldDecision() throws {
        var input = snapshot()
        let card: JSON = ["type": "approval_request", "threadId": "t", "id": "card", "requestId": "ask"]
        input["projection"]["visibleTurnItems"] = [["item": card]]
        input["projection"]["runtimeRequests"] = [["id": "ask", "status": "resolved", "decision": "decline"]]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertEqual(state.detail.items.first?.raw["resolvedRequest"]["decision"], "decline")
        try state.apply(update(11, "runtime-request.updated", ["id": "ask", "status": "pending"]))
        XCTAssertEqual(state.detail.requestItems, [card])
        XCTAssertEqual(state.detail.items.first?.raw["resolvedRequest"], .null)
        try state.apply(update(12, "runtime-request.updated", [
            "id": "ask", "status": "resolved", "decision": "accept", "feedback": "Proceed"
        ]))
        XCTAssertTrue(state.detail.requestItems.isEmpty)
        XCTAssertEqual(state.detail.items.first?.text, "Proceed")
    }

    func testOlderPageKeepsAnsweredAppRequestAndNeverActivatesInheritedCards() throws {
        let state = try ThreadProjection(snapshot: snapshot())
        let move: JSON = [
            "type": "handoff_request", "threadId": "t", "id": "move", "ordinal": 1, "handoffStatus": "pending"
        ]
        var accepted = move
        accepted["handoffStatus"] = "accepted"
        try state.apply(update(11, "turn-item.updated", move))
        XCTAssertEqual(state.detail.requestItems, [move])
        try state.apply(update(12, "turn-item.updated", accepted))
        let feedback: JSON = [
            "type": "feedback_request", "threadId": "t", "id": "send", "runId": "r", "feedbackStatus": "pending"
        ]
        var inherited = feedback
        inherited["threadId"] = "parent"
        inherited["id"] = "parent-send"
        try state.prepend([
            "items": [["item": inherited], ["item": move], ["item": feedback]], "hasMoreHistory": false
        ], requestedCursor: "before")
        XCTAssertEqual(state.detail.requestItems, [feedback])
        XCTAssertEqual(state.detail.items.first { $0.id == "move" }?.raw["handoffStatus"], "accepted")
        XCTAssertEqual(state.sourceThreadID(of: "parent-send"), "parent")
        try state.apply(update(13, "run.updated", ["id": "r", "status": "rolled_back"]))
        XCTAssertTrue(state.detail.requestItems.isEmpty)
    }

    func testPrivateRequestsStayWithTheirSourceThreadAndCloseWhenAnswered() throws {
        let secret: JSON = [
            "type": "secret_request", "id": "key", "threadId": "t", "ordinal": 1, "secretStatus": "pending"
        ]
        let link: JSON = [
            "type": "link_request", "id": "link", "threadId": "t", "ordinal": 4, "linkStatus": "pending"
        ]
        let signIn: JSON = [
            "type": "system_notice", "id": "docs", "threadId": "t", "ordinal": 5, "providerThreadId": "provider",
            "mcpSignIn": ["server": "Docs"], "updatedAt": "2026-01-12T12:00:00Z"
        ]
        var input = snapshot()
        input["projection"]["visibleTurnItems"] = [
            ["visibility": "inherited", "sourceThreadId": "parent", "item": secret],
            ["visibility": "local", "sourceThreadId": "t", "item": link],
            ["visibility": "inherited", "sourceThreadId": "parent", "item": signIn],
        ]
        input["projection"]["turnItems"] = [secret, link]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertEqual(state.detail.prompts.map(\.kind), [.link])
        XCTAssertTrue(state.detail.items.compactMap(MCPSignInNotice.init).isEmpty)
        XCTAssertEqual(TimelineItem(wire: signIn).flatMap(MCPSignInNotice.init)?.input,
                       ["threadId": "t", "providerThreadId": "provider", "server": "Docs"])

        var linked = link
        linked["linkStatus"] = "linked"
        try state.apply(update(11, "turn-item.updated", linked))
        XCTAssertTrue(state.detail.prompts.isEmpty)

        input["projection"]["visibleTurnItems"] = [["item": reply]]
        input["projection"]["turnItems"] = [secret]
        let older = try ThreadProjection(snapshot: input)
        XCTAssertEqual(older.detail.prompts.map(\.kind), [.secret])
        var answered = secret
        answered["secretStatus"] = "saved"
        try older.apply(update(11, "turn-item.updated", answered))
        try older.prepend([
            "items": [["visibility": "local", "sourceThreadId": "t", "item": secret]], "hasMoreHistory": false
        ], requestedCursor: "before")
        XCTAssertTrue(older.detail.prompts.isEmpty)
        XCTAssertEqual(older.detail.items.first?.raw["secretStatus"], "saved")
    }

    func testOutOfWindowApprovalAndProviderCapabilitiesFollowLiveState() throws {
        var input = snapshot()
        var run = running
        run["activeAttemptId"] = "a"
        input["projection"]["runs"] = [run]
        input["projection"]["providerTurns"] = [["id": "turn", "status": "running", "runAttemptId": "a"]]
        let card: JSON = ["type": "approval_request", "id": "old", "requestId": "ask", "prompt": "Continue?"]
        input["projection"]["turnItems"] = [card]
        input["projection"]["runtimeRequests"] = [["id": "ask", "status": "pending"]]
        input["projection"]["providerSessions"] = [["id": "s", "capabilities": ["turns": ["supportsActiveSteering": false]]]]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertEqual(state.detail.requestItems, [card])
        XCTAssertFalse(state.detail.supportsSteer)
        try state.apply(update(11, "runtime-request.updated", ["id": "ask", "status": "resolved"]))
        XCTAssertTrue(state.detail.pendingRequests.isEmpty)
        XCTAssertTrue(state.detail.requestItems.isEmpty)
        try state.apply(update(12, "provider-session.updated", [
            "id": "s", "capabilities": ["turns": ["supportsInterrupt": true, "supportsSteeringByInterruptRestart": true]]
        ]))
        XCTAssertTrue(state.detail.supportsSteer)
        try state.apply(update(13, "turn-item.updated", [
            "type": "run_interrupt_request", "id": "stop", "runId": "r", "ordinal": 4, "status": "waiting"
        ]))
        XCTAssertFalse(state.detail.supportsSteer)
    }

    func testForceStopStaysBoundToTheRunThatIgnoredStop() throws {
        let state = try ThreadProjection(snapshot: snapshot())
        var stop: JSON = ["type": "run_interrupt_request", "id": "stop", "runId": "r", "ordinal": 4, "status": "waiting"]
        try state.apply(update(11, "turn-item.updated", stop))
        XCTAssertEqual(state.detail.stopRequest, .init(run: "r", unresponsive: false))
        stop["unresponsiveAt"] = "2026-12-01T13:00:00Z"
        try state.apply(update(12, "turn-item.updated", stop))
        try state.apply(update(13, "run.created", ["id": "next", "ordinal": 3, "status": "queued"]))
        XCTAssertEqual(state.detail.stopRequest, .init(run: "r", unresponsive: true))

        try state.apply(update(14, "run.updated", ["id": "r", "ordinal": 2, "status": "interrupted"]))
        XCTAssertNil(state.detail.stopRequest)
        _ = state.setShellTasks([["taskId": "remaining"]])
        XCTAssertEqual(state.detail.stopRequest?.run, "r")
        try state.apply(update(15, "run.updated", ["id": "next", "ordinal": 3, "status": "running"]))
        XCTAssertNil(state.detail.stopRequest)
        try state.apply(update(16, "turn-item.updated", stop))
        XCTAssertNil(state.detail.stopRequest)
    }

    func testIdleRewindUsesAttachedSessionAndLiveCheckpointScope() throws {
        var input = snapshot()
        input["projection"]["thread"]["activeProviderThreadId"] = "provider"
        input["projection"]["runs"] = [["id": "r", "ordinal": 2, "status": "completed"]]
        input["projection"]["providerThreads"] = [["id": "provider", "providerSessionId": "s"]]
        input["projection"]["providerSessions"] = [[
            "id": "s", "capabilities": [
                "threads": ["canRollbackThread": true],
                "checkpointing": ["providerCanRollbackConversation": true]
            ]
        ]]
        let state = try ThreadProjection(snapshot: input)
        XCTAssertEqual(state.detail.supportsRollback, true)
        try state.apply(update(11, "checkpoint-scope.created", ["id": "scope"]))
        XCTAssertEqual(state.detail.checkpointScopes, [["id": "scope"]])
        try state.apply(update(12, "run.updated", ["id": "r", "ordinal": 2, "status": "rolled_back"]))
        XCTAssertEqual(state.detail.rewindRuns["r"]?["status"], "rolled_back")
        XCTAssertTrue(state.detail.items.isEmpty)
        try state.apply(update(13, "provider-session.detached", ["providerSessionId": "s"]))
        XCTAssertEqual(state.detail.supportsRollback, false)
    }

    func testSlowArchivePageAndMetadataRefreshCannotReplaceLiveShell() throws {
        let snapshot: JSON = ["snapshotSequence": 2, "projects": [], "threads": [thread]]
        let state = try ShellProjection(snapshot: snapshot)
        var edited = thread
        edited["title"] = "New"
        edited["updatedAt"] = "2026-01-01T00:00:01.000Z"
        edited["lastVisitedAt"] = 1767225600000
        edited["latestRunCompletedAt"] = edited["updatedAt"]
        state.apply(["kind": "thread.updated", "sequence": 7, "thread": edited])
        var archived = thread
        archived["archivedAt"] = "2026-01-01T00:00:00Z"
        try state.addPage(["snapshotSequence": 6, "threads": [archived]], archive: true)
        state.apply(["kind": "snapshot", "snapshot": snapshot, "resolvedRepositoryIdentityRoots": []])
        let row = try XCTUnwrap(state.snapshot.threads.first)
        XCTAssertEqual(row.title, "New")
        XCTAssertNil(row.archivedAt)
        XCTAssertTrue(row.isUnread)
        XCTAssertEqual(state.sequence, 7)
        let hits = state.matches(["matches": [["threadId": "t", "messageId": "message", "snippet": "Matched text"]]])
        XCTAssertEqual(hits.first?.preview, "Matched text")
        XCTAssertEqual(hits.first?.searchMessageID, "message")
        XCTAssertEqual(hits.first?.searchSnippet, "Matched text")
        XCTAssertNil(state.snapshot.threads.first?.preview)
        XCTAssertNil(state.snapshot.threads.first?.searchMessageID)
    }
}
