import XCTest
@testable import T3Code

final class AgentRosterTests: XCTestCase {
    func testCurrentWorkKeepsLiveAgentsAndWorkflowsAcrossTurns() {
        let thread = ThreadSummary(id: "parent", projectId: "p", title: "Work")
        var detail = ThreadDetail(thread: thread)
        detail.rewindRuns = [
            "old": ["id": "old", "ordinal": 1, "startedAt": 1, "status": "completed"],
            "gone": ["id": "gone", "ordinal": 2, "startedAt": 2, "status": "rolled_back"],
            "latest": ["id": "latest", "ordinal": 3, "startedAt": 3, "status": "completed"],
            "queued": ["id": "queued", "ordinal": 4, "startedAt": .null, "status": "queued"]
        ]
        detail.subagents = [
            ["id": "earlier", "threadId": "parent", "runId": "old", "status": "completed"],
            ["id": "flow", "threadId": "parent", "runId": "old", "status": "completed", "workflow": [:]],
            ["id": "lost", "threadId": "parent", "runId": "gone", "status": "running"],
            ["id": "done", "threadId": "parent", "runId": "latest", "status": "completed"],
            ["id": "live", "threadId": "parent", "runId": "old", "status": "waiting"]
        ]
        let roster = AgentRoster(AgentSource(detail: detail, canOperate: true), items: [])
        XCTAssertEqual(roster.current.map(\.id), ["live", "done", "flow"])
        XCTAssertEqual(Set(roster.all.map(\.id)), ["live", "done", "flow", "earlier"])
    }

    func testStopTargetsMatchProviderAndTaskOwnership() {
        var raw: JSON = ["id": "agent", "threadId": "parent", "runId": "run", "status": "running",
                         "origin": "app_owned", "childThreadId": "child"]
        XCTAssertEqual(AgentRecord(raw)?.stop, .child(thread: "parent", run: "run", id: "agent", child: "child"))
        raw["origin"] = "provider_native"
        raw["driver"] = "claudeAgent"
        raw["nativeTaskRef"] = ["strength": "weak", "nativeId": "task"]
        XCTAssertNil(AgentRecord(raw)?.stop)
        raw["nativeTaskRef"]["strength"] = "strong"
        XCTAssertEqual(AgentRecord(raw)?.stop, .native(thread: "parent", run: "run", id: "agent"))
        raw["workflow"] = ["name": "Build"]
        XCTAssertEqual(AgentRecord(raw)?.stop, .workflow(thread: "parent", id: "agent"))
        raw["status"] = "completed"
        XCTAssertNil(AgentRecord(raw)?.stop)
    }

    func testLinkedBackgroundWorkUsesItsOwnEnvironmentAndRechecksStop() {
        var detail = ThreadDetail(thread: ThreadSummary(id: "parent", projectId: "p", title: "Work"))
        let item = TimelineItem(id: "row", kind: .tool, text: "", raw: [
            "type": "subagent", "remoteChild": ["environmentId": "other", "threadId": "child", "label": "Mac"]
        ])
        detail.backgroundTasks = [["kind": "subagent", "taskId": "task", "itemId": "row"]]
        let source = AgentSource(detail: detail, canOperate: true)
        let roster = AgentRoster(source, items: [item])
        XCTAssertEqual(roster.background.first?.destination, .linked(environment: "other", thread: "child", label: "Mac"))
        let stop = AgentStop.background(thread: "parent", run: nil, tasks: ["task"])
        XCTAssertTrue(roster.permits(stop))
        XCTAssertFalse(AgentRoster(AgentSource(detail: detail, canOperate: false), items: [item]).permits(stop))
        detail.backgroundTasks = [["kind": "command", "taskId": "new"]]
        XCTAssertFalse(AgentRoster(AgentSource(detail: detail, canOperate: true), items: []).permits(stop))
        detail.isCached = true
        XCTAssertNil(AgentRoster(AgentSource(detail: detail, canOperate: true), items: []).backgroundStop)
    }
}
