import XCTest
@testable import T3Code

final class PromptsTests: XCTestCase {
    func testChoicesKeepProviderValuesAndSelectionOrder() {
        let question: JSON = [
            "id": "targets", "multiSelect": true, "required": true, "minSelections": 2,
            "options": [["label": "Host", "value": " first\t"], ["label": "Host", "value": ""]],
        ]
        var answer = PromptAnswer(text: "custom")
        XCTAssertNil(answer.value(for: question, hasFiles: true))
        answer.select("", multiple: true)
        XCTAssertNil(answer.value(for: question, hasFiles: false))
        answer.select(" first\t", multiple: true)
        XCTAssertEqual(answer.value(for: question, hasFiles: false), ["", " first\t"])
        answer.select("", multiple: true)
        XCTAssertNil(answer.value(for: question, hasFiles: false))
    }

    func testEditorAndOptionalAnswersHaveDistinctEmptyValues() {
        let questions: [JSON] = [
            ["id": "edit", "initialAnswer": "  keep whitespace\n"],
            ["id": "choice", "required": false, "options": [["label": "Option"]]],
            ["id": "extras", "multiSelect": true, "options": [["label": "Option"]]],
            ["id": "notes", "required": false],
            ["id": "file"],
        ]
        XCTAssertNil(PromptAnswer.collect(questions, drafts: [:], withFiles: []))
        XCTAssertEqual(PromptAnswer.collect(questions, drafts: [:], withFiles: ["file"]), [
            "edit": "  keep whitespace\n", "extras": [], "notes": "", "file": "",
        ])
        XCTAssertEqual(PromptAnswer(text: "").value(for: questions[0], hasFiles: false), "")
    }

    func testApprovalDetailsCanLiveOutsideVisibleHistory() {
        var detail = ThreadDetail(thread: ThreadSummary(id: "t", projectId: "p", title: "Work"))
        detail.pendingRequests = [
            ["id": "a", "kind": "command", "responseCapability": ["type": "live"]],
            ["id": "b", "kind": "user_input", "responseCapability": ["type": "message"]],
            ["id": "c", "kind": "dynamic_tool_call"],
        ]
        detail.requestItems = [
            ["type": "approval_request", "requestId": "a", "prompt": "first"],
            ["type": "approval_request", "requestId": "a", "prompt": "updated"],
            ["type": "user_input_request", "requestId": "b", "questions": []],
        ]
        XCTAssertEqual(detail.prompts.map(\.id), ["a", "b"])
        XCTAssertEqual(detail.prompts.first?.item["prompt"], "updated")
        XCTAssertTrue(detail.prompts.allSatisfy(\.actionable))
        detail.pendingRequests[0]["responseCapability"] = ["type": "not_resumable"]
        XCTAssertFalse(detail.prompts[0].actionable)
        XCTAssertEqual(visibleApprovalText("one\r\u{202e}two\n"), "one⟨U+000D⟩⟨U+202E⟩two\n")
    }

    func testOnlySettledActivePlansCanBeImplemented() {
        var detail = ThreadDetail(thread: ThreadSummary(id: "t", projectId: "p", title: "Work"))
        detail.plans = [["id": "plan", "kind": "proposed_plan", "status": "active", "detailInTurnItem": true, "markdown": ""]]
        detail.items = [TimelineItem(id: "row", kind: .plan, text: "# Plan",
                                     raw: ["type": "proposed_plan", "planId": "plan", "markdown": "# Plan"])]
        XCTAssertEqual(detail.prompts.first?.item["markdown"], "# Plan")
        detail.thread.isRunning = true
        XCTAssertTrue(detail.prompts.isEmpty)
        detail.thread.isRunning = false
        detail.plans[0]["status"] = "completed"
        XCTAssertTrue(detail.prompts.isEmpty)
        XCTAssertEqual(detail.planPrompt("plan")?.actionable, false)
    }
}

extension PromptsTests {
    func testHistoryUsesOptionLabelsAndKeepsAttachmentOnlyAnswers() throws {
        let file: JSON = ["id": "f", "name": "diagram.png", "type": "image"]
        let row: JSON = [
            "type": "user_input_request",
            "questions": [["id": "choice", "question": "Which?", "options": [["label": "First", "value": " 1 "]]]],
            "questionAnswer": [
                "answers": ["choice": ["answers": [" 1 ", "custom"]]],
                "questionTextById": ["file": "Diagram?"],
                "attachmentsByQuestionId": ["file": [file]],
            ],
        ]
        let result = try XCTUnwrap(PromptHistory.render(row))
        XCTAssertEqual(result.text, "Which?\nFirst, custom\n\nDiagram?")
        XCTAssertEqual(result.attachments, [file])
    }

    func testHistoryCollapsesOnlyTheContextPayloadThatBelongsToAnAnswer() {
        let marker = "[File: App.swift; ref=one]"
        let body = "\n\n<t3_context version=\"1\">\n<context kind=\"file\" id=\"one\">\ncontents\n</context>\n</t3_context>"
        func history(_ text: String) -> String? {
            PromptHistory.render([
                "type": "user_input_request", "questions": [["id": "q", "question": "Where?"]],
                "resolvedRequest": ["status": "resolved", "answers": ["q": .string(text)]],
            ])?.text
        }
        XCTAssertEqual(history(marker + body), "Where?\n[File: App.swift]")
        XCTAssertEqual(history(body), "Where?\n" + body)
    }

    func testFeedbackOnlyUsesConversationAfterOptInAndOnlyInTheOwningThread() throws {
        var detail = ThreadDetail(thread: ThreadSummary(id: "t", projectId: "p", title: "Work"))
        detail.requestItems = [[
            "id": "f", "threadId": "t", "type": "feedback_request", "feedbackStatus": "pending",
            "preview": ["subject": "Report", "trace": ["entries": []]],
            "conversationTrace": ["entries": [["text": "Conversation"]]],
        ]]
        let prompt = try XCTUnwrap(detail.prompts.first)
        XCTAssertEqual(prompt.feedbackPreview(includingConversation: false), prompt.item["preview"])
        XCTAssertEqual(prompt.feedbackPreview(includingConversation: true)["trace"], prompt.item["conversationTrace"])
        detail.thread.id = "fork"
        XCTAssertTrue(detail.prompts.isEmpty)
    }

    func testOnlyNestedAgentAndSideChatApprovalsNeedSubscriptions() {
        var child = ThreadSummary(id: "a", projectId: "p", title: "Agent", parentThreadId: "root")
        child.raw = ["lineage": ["relationshipToParent": "subagent"]]
        var nested = ThreadSummary(id: "b", projectId: "p", title: "Nested", parentThreadId: "a")
        nested.raw = ["lineage": ["sideChat": true], "pendingRuntimeRequest": ["kind": "command"]]
        var fork = nested
        fork.id = "fork"
        fork.raw["lineage"] = ["relationshipToParent": "fork"]
        var snapshot = ShellSnapshot(threads: [nested, fork, child])
        XCTAssertEqual(PromptScope(snapshot, threadID: "root").children, ["b": "Nested"])
        snapshot.threads[0].raw["pendingRuntimeRequest"] = .null
        XCTAssertTrue(PromptScope(snapshot, threadID: "root").children.isEmpty)
    }

    func testOnlyAnAgentRequestedMoveIncludesItsTurnItem() throws {
        var detail = ThreadDetail(thread: ThreadSummary(id: "t", projectId: "p", title: "Work"))
        detail.requestItems = [["id": "move", "threadId": "t", "type": "handoff_request", "handoffStatus": "pending"]]
        XCTAssertEqual(detail.prompts.first?.moveFields, ["threadId": "t", "turnItemId": "move"])
        detail.requestItems = []
        detail.thread.raw["handoff"] = ["state": "pending", "handoffId": "m"]
        XCTAssertFalse(detail.canStartMove)
        XCTAssertEqual(detail.prompts.first?.cancelMoveFields, ["threadId": "t", "handoffId": "m"])
        detail.thread.raw["handoff"]["state"] = "failed"
        XCTAssertTrue(detail.canStartMove)
        XCTAssertEqual(detail.prompts.first?.moveFields, ["threadId": "t"])
    }

    func testOnlyAnImportedThreadCanLiftItsLinkRestrictions() {
        var detail = ThreadDetail(thread: ThreadSummary(id: "child", projectId: "p", title: "Work"))
        detail.thread.raw["linkOrigin"] = ["sessionId": "link", "label": "Mac"]
        XCTAssertFalse(detail.canStartMove)
        XCTAssertTrue(detail.prompts.isEmpty)
        detail.thread.id = "thread:import:work"
        XCTAssertEqual(detail.prompts.map(\.kind), [.adopt])
        XCTAssertFalse(detail.canStartMove)
        detail.thread.raw["linkOrigin"]["adopted"] = true
        XCTAssertTrue(detail.prompts.isEmpty)
        XCTAssertTrue(detail.canStartMove)
    }

    func testRecoveryTargetsTheCurrentRunAndLeavesIndependentSnoozeAlone() throws {
        let reset: JSON = "2026-10-01T11:00:00Z"
        var thread = ThreadSummary(id: "t", projectId: "p", title: "Work", status: "failed")
        thread.raw = [
            "lastErrorClass": "usage_limit", "latestRunId": "new", "usageLimitResetAt": reset,
            "latestRunCompletedAt": "2026-10-01T10:00:00Z", "snoozedUntil": reset,
            "limitRecovery": ["runId": "old", "resetAt": reset, "autoResume": true, "snooze": true],
        ]
        let recovery = LimitRecovery(try XCTUnwrap(LimitRecovery.prompt(thread)).item)
        XCTAssertTrue(recovery.canSchedule)
        XCTAssertFalse(recovery.snoozed)
        XCTAssertEqual(recovery.update(resume: true), ["runId": "new", "resetAt": reset, "autoResume": true])
        thread.raw["limitRecovery"]["runId"] = "new"
        let active = LimitRecovery(try XCTUnwrap(LimitRecovery.prompt(thread)).item)
        XCTAssertTrue(active.snoozed)
        XCTAssertEqual(active.update(resume: false), ["runId": "new", "resetAt": reset, "snooze": false])
    }
}
