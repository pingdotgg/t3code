import XCTest
@testable import T3Code

final class SendRecoveryTests: XCTestCase {
    func testMigratedSendDoesNotReturnAfterMovingToItsThread() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let folder = FileManager.default.temporaryDirectory.appending(path: suite)
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: folder)
        }
        let file = folder.appending(path: "Drafts.sqlite")
        let source = "mac/new/project"
        let destination = "mac/thread/initial"
        let preference = "composer.draft." + source
        let send = PendingSend(threadID: "initial", workspace: ["type": "root"], message: ComposerDraft(text: "Run").message)
        let pending = try JSONEncoder().encode(ComposerDraft(text: "Next", pendingSend: send))
        let followUp = try JSONEncoder().encode(ComposerDraft(text: "Next"))
        defaults.set(pending, forKey: preference)
        do {
            let store = try DraftStore(at: file, defaults: defaults)
            XCTAssertEqual(try store.read(source), pending)
            XCTAssertNil(defaults.data(forKey: preference))
            try store.write([source: nil, destination: followUp])
        }

        // Preferences can still contain the old delivery ID after an interrupted migration.
        defaults.set(pending, forKey: preference)
        let reopened = try DraftStore(at: file, defaults: defaults)
        XCTAssertNil(try reopened.read(source))
        XCTAssertEqual(try reopened.read(destination), followUp)
    }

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
        let destination = environment + "/thread/" + pending.threadID
        ComposerDrafts.save(ComposerDraft(text: "Already here"), for: destination)
        try reopened.acknowledge(pending.message, movingTo: destination)
        XCTAssertEqual(try ComposerDrafts.read(destination), ComposerDraft(text: "Already here\n\nNext"))
        XCTAssertEqual(try ComposerDrafts.read(key), ComposerDraft())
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
        // A previous build saved the queued text twice. Opening it frees the editor.
        draft.outbox = reply
        ComposerDrafts.save(draft, for: reply.key)
        ComposerDrafts.persist()
        XCTAssertEqual(try ComposerDrafts.read(reply.key).text, "")
        XCTAssertTrue(ComposerViewController.transition(reply, to: .sending))
        XCTAssertFalse(ComposerViewController.transition(reply, to: .sending))

        let rpc = RPCClient(environmentID: environment)
        let reopened = ComposerViewController()
        reopened.configure(draftID: reply.key, rpc: rpc)
        XCTAssertEqual(reopened.pendingSend, attempt)
        XCTAssertThrowsError(try reopened.beginSend(draft.message, threadID: "t", workspace: nil))
        reopened.insert("Check again")
        XCTAssertTrue(ComposerViewController.transition(reply, to: .sent))
        XCTAssertEqual(try ComposerDrafts.read(reply.key).text, "Check again")
        XCTAssertNil(reopened.pendingSend)
        await rpc.close()
    }

    @MainActor
    func testOnlyAConfirmedRejectionGivesAnOfflineReplyANewID() throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let selection = ChatSelection(instanceId: "mac", model: "swift")
        let message = ComposerDraft(text: "Check the patch").message
        let attempt = PendingSend(threadID: "t", workspace: nil, message: message)
        var reply = OfflineSend(environmentID: environment, attempt: attempt, projectID: "p",
                                directory: "/work", branch: nil, selection: selection, previous: selection)
        var draft = ComposerDraft(text: "Keep typing")
        draft.queue = [reply]
        ComposerDrafts.save(draft, for: reply.key)
        XCTAssertTrue(ComposerViewController.transition(reply, to: .sending))
        XCTAssertTrue(ComposerViewController.transition(reply, to: .unconfirmed))
        XCTAssertTrue(ComposerViewController.transition(reply, to: .checking))
        XCTAssertTrue(ComposerViewController.transition(reply, to: .retry))
        draft = try ComposerDrafts.read(reply.key)
        XCTAssertEqual(draft.queue.first?.attempt, attempt)
        draft.queue[0].paused = false
        ComposerDrafts.save(draft, for: reply.key)
        XCTAssertTrue(ComposerViewController.transition(reply, to: .sending))
        XCTAssertTrue(ComposerViewController.transition(reply, to: .rejected(.checkout)))
        let saved = try ComposerDrafts.read(reply.key)
        reply = try XCTUnwrap(saved.queue.first)
        XCTAssertTrue(reply.paused)
        XCTAssertEqual(reply.pauseReason, .checkout)
        XCTAssertNotEqual(reply.attempt.messageID, attempt.messageID)
        XCTAssertEqual(reply.attempt.message, message)
        XCTAssertEqual(saved.text, draft.text)
        XCTAssertNil(saved.pendingSend)
    }

    @MainActor
    func testOfflineLaunchMovesFollowUpsInOrderAndProtectsAnUnconfirmedMessage() throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let key = environment + "/new/p"
        let selection = ChatSelection(instanceId: "work", model: "swift")
        let workspace: JSON = ["type": "worktree", "baseRef": "main"]
        let file = ComposerAttachment(id: UUID(), name: "note", mimeType: "text/plain", sizeBytes: 4)
        let entries = ["Start", "Next", "Last"].map { text in
            let message = DraftMessage(text: text, attachments: text == "Next" ? [file] : [], freshContext: false)
            let attempt = PendingSend(threadID: "t", workspace: workspace, message: message)
            return OfflineSend(environmentID: environment, attempt: attempt, projectID: "p", directory: "/work",
                               branch: nil, selection: selection, previous: nil, launchDraft: key)
        }
        var draft = ComposerDraft(text: "Last thing to type", choice: selection, workspace: workspace)
        draft.queue = entries
        ComposerDrafts.save(draft, for: key)
        ComposerDrafts.persist()
        XCTAssertFalse(ComposerViewController.transition(entries[1], to: .sending))
        XCTAssertTrue(ComposerViewController.transition(entries[0], to: .sending))
        let created = ThreadSummary(id: "t", projectId: "p", title: "Work", branch: "fix", worktreePath: "/new/tree")
        XCTAssertTrue(ComposerViewController.transition(entries[0], to: .sent, created: created))
        let target = environment + "/thread/t"
        XCTAssertEqual(try ComposerDrafts.read(key), ComposerDraft())
        let restored = try ComposerDrafts.read(target)
        XCTAssertEqual(restored.text, draft.text)
        XCTAssertEqual(restored.queue.map { $0.attempt.messageID }, entries.dropFirst().map { $0.attempt.messageID })
        XCTAssertEqual(restored.queue.first?.key, target)
        XCTAssertEqual(restored.queue.first?.directory, "/new/tree")
        XCTAssertEqual(ComposerDrafts.unusedFiles([file]), [])
        let next = try XCTUnwrap(restored.queue.first)
        XCTAssertTrue(ComposerViewController.transition(next, to: .sending))
        XCTAssertTrue(ComposerViewController.transition(next, to: .unconfirmed))
        XCTAssertFalse(try ComposerDrafts.read(target).waitingToSend)
        XCTAssertFalse(ComposerViewController.transition(next, to: .sending))
        XCTAssertTrue(ComposerViewController.transition(next, to: .checking))
        XCTAssertTrue(ComposerViewController.transition(next, to: .sent))
        XCTAssertEqual(try ComposerDrafts.read(target).queue.first?.attempt.message.text, "Last")
        XCTAssertEqual(ComposerDrafts.unusedFiles([file]), [file])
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
        XCTAssertEqual(try ComposerDrafts.read(key).pendingSend, replacement)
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
