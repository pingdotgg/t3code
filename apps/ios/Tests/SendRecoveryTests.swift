import XCTest
@testable import T3Code

final class SendRecoveryTests: XCTestCase {
    @MainActor
    func testReopeningKeepsLaunchIDsAndAcknowledgesOnlyTheOriginalDraft() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/new/project"
        let workspace: JSON = ["type": "existing_worktree", "worktreePath": "/work/review", "branch": "review"]
        let file = ComposerAttachment(id: UUID(), name: "note", mimeType: "text/plain", sizeBytes: 8)
        let rpc = RPCClient(environmentID: environment)
        let composer = ComposerViewController()
        let original = ComposerDraft(text: "Review", attachments: [file], workspace: workspace)
        ComposerDrafts.save(original, for: key)
        composer.configure(draftID: key, rpc: rpc)
        let attempt = try composer.beginSend(original.message, threadID: nil, workspace: workspace)
        let reopened = ComposerViewController()
        reopened.configure(draftID: key, rpc: rpc)
        XCTAssertEqual(reopened.selectedWorkspace, workspace)
        let pending = try XCTUnwrap(reopened.pendingSend)
        XCTAssertEqual(pending, attempt)
        let missing = try await pending.wasAccepted(detail: nil) { _, _ in ["item": .null] }
        XCTAssertFalse(missing)
        XCTAssertEqual(try reopened.beginSend(original.message, threadID: nil, workspace: workspace), attempt)

        reopened.insert("Next")
        let accepted = try await pending.wasAccepted(detail: nil) { method, payload in
            XCTAssertEqual(method, "orchestration.getTurnItem")
            XCTAssertEqual(payload["threadId"].string, attempt.threadID)
            XCTAssertEqual(payload["itemId"].string, "turn-item:message:" + attempt.messageID)
            return ["item": ["type": "user_message", "id": payload["itemId"], "threadId": payload["threadId"],
                             "messageId": .string(attempt.messageID)]]
        }
        XCTAssertTrue(accepted)
        try reopened.acknowledge(pending.message)
        let destination = environment + "/thread/" + pending.threadID
        ComposerDrafts.save(ComposerDraft(text: "Already here"), for: destination)
        reopened.promoteDraft(to: destination)
        XCTAssertEqual(ComposerDrafts.read(destination), ComposerDraft(text: "Already here\n\nNext"))
        XCTAssertEqual(ComposerDrafts.read(key), ComposerDraft())
        await rpc.close()
    }

    @MainActor
    func testOfflineReplyCanBeClaimedOnceAndKeepsLaterTyping() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let choice = ChatSelection(instanceId: "work", model: "swift")
        var draft = ComposerDraft(text: "Check", choice: choice)
        let attempt = PendingSend(threadID: "t", workspace: nil, message: draft.message)
        let reply = OfflineSend(environmentID: environment, attempt: attempt, projectID: "p", directory: "/work",
                                 branch: "main", selection: choice, previous: choice)
        ComposerDrafts.save(draft, for: reply.key)
        XCTAssertFalse(ComposerViewController.transition(reply, to: .sending))
        draft.outbox = reply
        ComposerDrafts.save(draft, for: reply.key)
        ComposerDrafts.persist()
        XCTAssertTrue(ComposerViewController.transition(reply, to: .sending))
        XCTAssertFalse(ComposerViewController.transition(reply, to: .sending))

        let rpc = RPCClient(environmentID: environment)
        let reopened = ComposerViewController()
        reopened.configure(draftID: reply.key, rpc: rpc)
        XCTAssertEqual(reopened.pendingSend, attempt)
        XCTAssertThrowsError(try reopened.beginSend(draft.message, threadID: "t", workspace: nil))
        reopened.insert("Next")
        XCTAssertTrue(ComposerViewController.transition(reply, to: .sent))
        XCTAssertEqual(ComposerDrafts.read(reply.key).text, "Next")
        XCTAssertNil(reopened.pendingSend)
        await rpc.close()
    }

    func testQueuedLaunchRequiresTheSameProjectFolderAndPermissionAfterReconnect() throws {
        let config: JSON = ["providers": [["instanceId": "work", "models": [["slug": "swift"]]]]]
        let catalog = ProviderCatalog(config: config)
        let choice = ChatSelection(instanceId: "work", model: "swift", runtimeMode: "full-access")
        let attempt = PendingSend(threadID: "t", workspace: ["type": "root"], message: ComposerDraft(text: "Fix").message)
        let send = OfflineSend(environmentID: "mac", attempt: attempt, projectID: "p", directory: "/work",
                               branch: nil, selection: choice, previous: nil, launchDraft: "mac/new/p")
        let project = Project(id: "p", title: "Work", workspaceRoot: "/work")
        XCTAssertTrue(send.accepts(project: project, catalog: catalog))
        var moved = project
        moved.workspaceRoot = "/other"
        XCTAssertFalse(send.accepts(project: moved, catalog: catalog))
        var restricted = config
        restricted["managedPolicy"] = ["limits": ["maxRuntimeMode": "approval-required"]]
        XCTAssertFalse(send.accepts(project: project, catalog: ProviderCatalog(config: restricted)))
    }

    func testAReusedBranchCannotRedirectTheDraftToAnotherCheckout() async throws {
        let project = Project(id: "p", title: "Project", workspaceRoot: "/work")
        let chosen: JSON = ["type": "existing_worktree", "branch": "review", "worktreePath": "/original"]
        do {
            _ = try await ChatCommands.validateWorkspace(chosen, project: project) { input in
                XCTAssertEqual(input["query"], "review")
                return ["isRepo": true, "refs": [["name": "review", "worktreePath": "/replacement"]]]
            }
            XCTFail("The selected checkout disappeared.")
        } catch is ComposerProblem {}
        let found = try await ChatCommands.validateWorkspace(chosen, project: project) { input in
            if input["cursor"] == .null { return ["isRepo": true, "refs": [], "nextCursor": 1] }
            return ["isRepo": true, "refs": [["name": "review", "worktreePath": "/original"]]]
        }
        XCTAssertEqual(found, chosen)
    }

    @MainActor
    func testLateReplyCannotClearANewerSendInTheSameThread() async throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/thread/t"
        let rpc = RPCClient(environmentID: environment)
        let first = ComposerViewController()
        first.configure(draftID: key, rpc: rpc)
        try first.prefill("First")
        let original = try first.beginSend(ComposerDrafts.read(key).message, threadID: "t", workspace: nil)

        let reopened = ComposerViewController()
        reopened.configure(draftID: key, rpc: rpc)
        XCTAssertEqual(try reopened.beginSend(original.message, threadID: "t", workspace: nil), original)
        reopened.insert(" revised")
        let replacement = try reopened.beginSend(ComposerDrafts.read(key).message, threadID: "t", workspace: nil)
        XCTAssertNotEqual(replacement.messageID, original.messageID)
        XCTAssertThrowsError(try first.acknowledge(original.message))
        XCTAssertEqual(ComposerDrafts.read(key).pendingSend, replacement)
        await rpc.close()
    }

    func testQueuedRunCountsAsAcceptedButCacheAndUnrelatedItemsDoNot() async throws {
        let pending = PendingSend(threadID: "t", workspace: nil, message: ComposerDraft(text: "Go").message)
        var detail = ThreadDetail(thread: ThreadSummary(id: "t", projectId: "p", title: "Test"))
        detail.queuedRuns = [["userMessageId": .string(pending.messageID)]]
        let queued = try await pending.wasAccepted(detail: detail) { _, _ in
            XCTFail("A queued run may not have a turn item yet.")
            return ["item": .null]
        }
        XCTAssertTrue(queued)
        detail.isCached = true
        do {
            _ = try await pending.wasAccepted(detail: detail) { _, _ in
                ["item": ["type": "user_message", "threadId": "t", "messageId": "other", "text": "Go"]]
            }
            XCTFail("An invalid lookup must stop the retry and keep the draft.")
        } catch is ComposerProblem {}
    }
}
