import XCTest
@testable import T3Code

final class ThreadGoalTests: XCTestCase {
    private func provider(_ driver: String = "codex", status: String = "paused") -> JSON {
        ["id": "active", "appThreadId": "t", "providerInstanceId": "work", "driver": .string(driver),
         "goal": ["status": .string(status), "objective": "Ship the app"]]
    }

    func testActiveProviderPublishesGoalChangesAndClearsWithoutTimelineEvents() throws {
        var other = provider()
        other["id"] = "other"
        other["goal"] = .null
        let state = try ThreadProjection(snapshot: ["snapshotSequence": 1, "projection": [
            "thread": ["id": "t", "projectId": "p", "activeProviderThreadId": "active"],
            "providerThreads": [other, provider()], "visibleTurnItems": []
        ]])
        XCTAssertEqual(state.detail.goal?.status, .paused)

        func apply(_ row: JSON) throws -> Bool {
            try state.apply(["sequence": .number(Double(state.sequence + 1)), "event": [
                "threadId": "t", "type": "provider-thread.updated", "payload": row
            ]])
        }
        var changed = provider(status: "active")
        XCTAssertTrue(try apply(changed))
        XCTAssertEqual(state.detail.goal?.status, .active)
        changed["goal"]["tokensUsed"] = 100
        XCTAssertFalse(try apply(changed))
        changed["goal"] = .null
        XCTAssertTrue(try apply(changed))
        XCTAssertNil(state.detail.goal)
        XCTAssertTrue(try apply(provider()))
        XCTAssertTrue(try apply(other))
        XCTAssertNil(state.detail.goal)
    }

    func testResumeWaitsForIdleAndRespectsProviderControls() throws {
        for status in ["paused", "blocked", "usage_limited", "budget_limited", "active", "complete"] {
            let goal = try XCTUnwrap(ThreadGoal(providerThread: provider(status: status)))
            XCTAssertEqual(goal.supports(.resume, whileRunning: false), status != "active" && status != "complete", status)
            XCTAssertFalse(goal.supports(.resume, whileRunning: true))
            XCTAssertTrue(goal.supports(.clear, whileRunning: true))
        }
        let claude = try XCTUnwrap(ThreadGoal(providerThread: provider("claudeAgent")))
        XCTAssertFalse(claude.supports(.resume, whileRunning: false))
        XCTAssertTrue(claude.supports(.clear, whileRunning: false))
        let antigravity = try XCTUnwrap(ThreadGoal(providerThread: provider("antigravity")))
        XCTAssertFalse(antigravity.supports(.resume, whileRunning: false))
        XCTAssertFalse(antigravity.supports(.clear, whileRunning: false))
        let openCode = try XCTUnwrap(ThreadGoal(providerThread: provider("opencode")))
        XCTAssertTrue(openCode.supports(.resume, whileRunning: false))
    }

    func testCommandsRequireTheOwningAccountAndCurrentWriteAccess() throws {
        let goal = try XCTUnwrap(ThreadGoal(providerThread: provider()))
        let catalog = ProviderCatalog(config: ["providers": [
            ["instanceId": "work", "driver": "codex", "models": [["slug": "model"]]],
            ["instanceId": "home", "driver": "codex", "models": [["slug": "model"]]]
        ]])
        var thread = ThreadSummary(id: "t", projectId: "p", title: "Thread",
                                   modelSelection: ["instanceId": "work", "model": "model"])
        XCTAssertTrue(goal.canSend(thread: thread, catalog: catalog, canOperate: true))
        XCTAssertFalse(goal.canSend(thread: thread, catalog: catalog, canOperate: false))
        XCTAssertFalse(goal.canSend(thread: thread, catalog: nil, canOperate: true))
        thread.modelSelection?["instanceId"] = "home"
        XCTAssertFalse(goal.canSend(thread: thread, catalog: catalog, canOperate: true))
    }

    func testStandaloneGoalCommandDoesNotRequestSteeringOrRestart() {
        let turn = ChatTurn(messageID: "m", text: ThreadGoal.Command.resume.rawValue,
                            selection: ChatSelection(instanceId: "work", model: "model"))
        let command = turn.dispatch(threadID: "t", delivery: .start)
        XCTAssertEqual(command["text"], "/goal resume")
        XCTAssertEqual(command["dispatchMode"]["type"], "start_immediately")
        XCTAssertNil(command.object?["deliveryIntent"])
        XCTAssertEqual(command["attachments"], [])
    }
}
