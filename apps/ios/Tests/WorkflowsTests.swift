import XCTest
@testable import T3Code

final class WorkflowsTests: XCTestCase {
    func testNestedAttentionTracksDeltasAndFreshSnapshots() {
        var runs = WorkflowRuns()
        runs.apply([
            "workflows": [["asks": [["kind": "review", "label": "Review"]]]],
            "runs": [
                ["runId": "root", "status": "waiting"],
                ["runId": "child", "parentRunId": "root", "status": "waiting"],
                ["runId": "skipped", "status": "skipped", "endedAt": "yesterday"]
            ],
            "questions": [["runId": "child", "name": "approve", "kind": "review"]]
        ])
        XCTAssertEqual(runs.listed(.attention, kind: "review", skipped: false), ["root"])
        XCTAssertEqual(runs.listed(.all, kind: nil, skipped: false), ["root"])
        runs.apply(["_tag": "changed", "closed": [["runId": "child", "name": "approve"]]])
        XCTAssertEqual(runs.changed, ["child", "root"])
        XCTAssertEqual(runs.listed(.running, kind: nil, skipped: false), ["root"])
        runs.apply(["_tag": "changed", "runs": [], "closed": [], "questions": [], "removed": []])
        XCTAssertEqual(runs.changed, [])
        XCTAssertEqual(runs.children["root"], ["child"])
        runs.apply(["_tag": "changed", "runs": [["runId": "child", "parentRunId": "root", "status": "paused"]]])
        XCTAssertEqual(runs.listed(.attention, kind: nil, skipped: false), ["root"])
        runs.apply(["_tag": "changed", "removed": ["child"]])
        XCTAssertEqual(runs.changed, ["child", "root"])
        XCTAssertEqual(runs.listed(.all, kind: nil, skipped: true), ["root", "skipped"])
        runs.apply(["runs": [], "questions": []])
        XCTAssertTrue(runs.roots.isEmpty)
        XCTAssertTrue(runs.kinds.isEmpty)
    }

    func testWorkflowReviewsKeepTheProjectAndHostOfTheOriginalReference() throws {
        let address: JSON = ["projectId": "p", "host": "forge.example", "repository": "a/b", "number": 17]
        var pull: JSON = ["kind": "pullRequest", "address": address, "title": "Review tests", "state": "open"]
        let item = try XCTUnwrap(WorkflowContent.review(pull))
        XCTAssertEqual(item.reference, address)
        XCTAssertEqual(item.key, "#17")
        pull["address"]["host"] = .null
        XCTAssertNil(WorkflowContent.review(pull))
        pull["address"] = address
        pull["address"]["expectedAccountId"] = "other"
        XCTAssertNil(WorkflowContent.review(pull))

        let issue: JSON = ["projectId": "p", "host": "tracker.example", "tracker": "linear", "scope": "team", "key": "APP-2"]
        let linked = try XCTUnwrap(WorkflowContent.review(["kind": "issue", "address": issue, "title": "Scrolling"]))
        XCTAssertEqual(linked.reference, issue)
        XCTAssertEqual(linked.key, "APP-2")
    }

    func testQuestionRequiresReasonOnlyForDeclaredChoices() {
        let question: JSON = [
            "runId": "run", "name": "review",
            "request": ["choices": ["Ship", "Revise"], "choiceDetails": [["value": "Revise", "requireReason": true]]]
        ]
        XCTAssertNil(WorkflowContent.answer(question, choice: "Revise", reason: "  "))
        XCTAssertNil(WorkflowContent.answer(question, choice: "Unknown", reason: "Something"))
        XCTAssertEqual(WorkflowContent.answer(question, choice: "Ship", reason: ""),
                       ["runId": "run", "name": "review", "choice": "Ship"])
        XCTAssertEqual(WorkflowContent.answer(question, choice: "Revise", reason: "  Tests failed.\n")?["reason"], "Tests failed.")
    }

    func testTimelineKeepsRetriesAndAgentWorkVisibleBetweenQuickSteps() {
        var step: JSON = ["kind": "step", "status": "completed", "attempts": 1,
                          "startedAt": "2026-01-01T00:00:00Z", "endedAt": "2026-01-01T00:00:00.800Z"]
        let quick = step
        step["attempts"] = 2
        let retried = step
        step["attempts"] = 1
        step["kind"] = "agent"
        let agent = step
        step["kind"] = "queue"
        step["endedAt"] = "2026-01-01T00:00:01Z"
        let waited = step
        XCTAssertEqual(WorkflowContent.timeline([quick, quick, retried, agent, waited, quick, quick]),
                       [[quick, quick], [retried], [agent], [waited], [quick, quick]])
    }

    func testResumeBelongsToTheFailureThatStoppedTheRun() {
        let failed: JSON = ["name": "publish", "status": "failed", "endedAt": "2026-01-01T00:00:05Z"]
        let concurrent: JSON = ["name": "check", "startedAt": "2026-01-01T00:00:04Z"]
        let later: JSON = ["name": "recover", "startedAt": "2026-01-01T00:00:05Z"]
        let paused: JSON = ["status": "paused"]
        XCTAssertEqual(WorkflowContent.pausedStep(paused, steps: [failed, concurrent]), "publish")
        XCTAssertNil(WorkflowContent.pausedStep(paused, steps: [failed, later]))
        XCTAssertNil(WorkflowContent.pausedStep(["status": "running"], steps: [failed]))
        XCTAssertNil(WorkflowContent.pausedStep(paused, steps: []))
    }

    func testQuestionHistoryDistinguishesAnswersFromWithdrawalsAndAgentData() throws {
        let result: JSON = ["choice": "Revise", "reason": "Missing tests", "answeredBy": "Laptop",
                            "answeredBySession": "session", "answeredAt": "2026-01-01T00:00:00Z"]
        let answer = try XCTUnwrap(WorkflowDecision(["kind": "ask", "result": result]))
        XCTAssertEqual(answer.choice, "Revise")
        XCTAssertEqual(answer.author, "Laptop")
        XCTAssertEqual(answer.reason, "Missing tests")
        XCTAssertEqual(answer.date, result["answeredAt"].workspaceDate)
        let withdrawn = try XCTUnwrap(WorkflowDecision(["kind": "ask", "result": ["withdrawn": ["by": "CLI", "reason": "  "]]]))
        XCTAssertNil(withdrawn.choice)
        XCTAssertEqual(withdrawn.author, "CLI")
        XCTAssertNil(withdrawn.reason)
        XCTAssertNil(WorkflowDecision(["kind": "agent", "result": result]))
        XCTAssertNil(WorkflowDecision(["kind": "ask", "result": ["unknown": "data"]]))
    }

    func testManualRunsAllowPausedSchedulesButExcludeBlockedBusyAndWebhookTasks() {
        var task: JSON = ["schedule": ["type": "interval"], "enabled": false, "lastRunStatus": "failed"]
        XCTAssertTrue(ScheduleDraft.canRunNow(task))
        task["lastRunStatus"] = "running"
        XCTAssertFalse(ScheduleDraft.canRunNow(task))
        task["lastRunStatus"] = "succeeded"
        task["blockedByPolicy"] = "Blocked"
        XCTAssertFalse(ScheduleDraft.canRunNow(task))
        task["blockedByPolicy"] = .null
        task["schedule"] = ["type": "webhook"]
        XCTAssertFalse(ScheduleDraft.canRunNow(task))
    }

    func testTaskEditPreservesWebhookAndModelOptionsWithoutRebindingThread() throws {
        let task: JSON = [
            "id": "task", "title": "Triage", "prompt": "Check the issue", "projectId": "project",
            "threadId": "thread", "threadMode": "continue", "enabled": true,
            "workspaceStrategy": ["type": "root"], "runtimeMode": "auto", "interactionMode": "plan",
            "creationSource": "web",
            "modelSelection": ["instanceId": "agent", "model": "model", "options": [["id": "effort", "value": "high"]]],
            "schedule": ["type": "webhook", "signature": ["header": "x-signature", "prefix": "", "encoding": "hex"],
                         "filters": [["path": "body.issue", "op": "exists"]]]
        ]
        var draft = ScheduleDraft(task: task, project: nil, catalog: nil)
        draft.title = "Issue triage"
        let payload = try XCTUnwrap(draft.payload())
        for key in ["modelSelection", "threadMode", "workspaceStrategy", "runtimeMode", "interactionMode", "creationSource"] {
            XCTAssertEqual(payload[key], task[key], key)
        }
        XCTAssertEqual(payload["schedule"]["signature"], task["schedule"]["signature"])
        XCTAssertNil(payload["schedule"].object?["filters"])
        draft.schedule["filters"] = []
        XCTAssertEqual(draft.payload()?["schedule"]["filters"], [])
        XCTAssertEqual(payload["requireExisting"], true)
        XCTAssertNil(payload.object?["threadId"])
        XCTAssertNil(payload.object?["unbindThread"])
        draft.chooseDestination("another")
        XCTAssertEqual(draft.payload()?["threadId"], "another")
        draft.chooseDestination(nil)
        XCTAssertEqual(draft.payload()?["unbindThread"], true)
    }

    func testWebhookFiltersPreserveExactValuesAndValidateGroups() {
        var filter = WebhookFilter(["path": "unknown", "op": "equals", "value": "  exact  "])
        XCTAssertNil(filter.payload)
        filter.path = "body.labels[].name"
        XCTAssertEqual(filter.payload?["value"], "  exact  ")
        filter.operation = "in"
        filter.value = "bug, docs, , tests"
        XCTAssertEqual(filter.payload?["value"], ["bug", "docs", "tests"])
        filter.value = ", ,"
        XCTAssertNil(filter.payload)
        filter.operation = "exists"
        XCTAssertNil(filter.payload?.object?["value"])
        XCTAssertTrue(WebhookSchedule.validKey("{{headers.delivery-id}}"))
        XCTAssertTrue(WebhookSchedule.validKey("issue-{{ body.issue.number }}-{{query.repo}}"))
        XCTAssertFalse(WebhookSchedule.validKey("{{body.id}}-{{unknown}}"))
        XCTAssertFalse(WebhookSchedule.validKey("constant"))
    }

    func testFirstRunCanBindDuringPromptEditsButAnotherDestinationCannotBeOverwritten() {
        let task: JSON = ["id": "t", "projectId": "p", "threadMode": "continue", "threadId": .null,
                          "workspaceStrategy": ["type": "root"], "title": "Daily", "prompt": "Report",
                          "modelSelection": ["instanceId": "agent", "model": "model"]]
        var draft = ScheduleDraft(task: task, project: nil, catalog: nil)
        draft.prompt = "Report the changes"
        var current = task
        current["threadId"] = "first"
        current["lastRunStatus"] = "running"
        XCTAssertTrue(draft.canReplace(current))
        XCTAssertNil(draft.payload()?.object?["threadId"])
        draft.chooseDestination("another")
        XCTAssertFalse(draft.canReplace(current))
        draft.chooseDestination(nil)
        current["title"] = "Edited elsewhere"
        XCTAssertFalse(draft.canReplace(current))
        XCTAssertFalse(draft.canReplace(nil))
    }

    func testScheduleIntervalsAcceptLocalDecimalsAndEnforceServerMinimum() {
        XCTAssertEqual(ScheduleDraft.interval("1,5", locale: Locale(identifier: "fr_FR")), 90_000)
        XCTAssertEqual(ScheduleDraft.interval("1.0000167"), 60_001)
        XCTAssertNil(ScheduleDraft.interval("0.999"))
        XCTAssertNil(ScheduleDraft.interval("inf"))
        XCTAssertNil(ScheduleDraft.interval("NaN"))
    }
}
