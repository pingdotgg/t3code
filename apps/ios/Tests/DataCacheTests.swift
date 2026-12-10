import XCTest
@testable import T3Code

final class DataCacheTests: XCTestCase {
    private func makeCache() -> (WorkspaceCache, URL) {
        let root = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        return (WorkspaceCache(root: root), root)
    }

    func testDiskPreviewContainsOnlyDisplayDataAndCannotResumeOrAct() async throws {
        let (cache, root) = makeCache()
        let owner = WorkspaceCache.Owner("env")
        let raw: JSON = ["token": "private-record"]
        let project = Project(id: "p", title: "App", workspaceRoot: "/work", raw: raw)
        let row = ThreadSummary(id: "t", projectId: "p", title: "Chat", activeRunId: "r", isRunning: true, raw: raw)
        let shell = ShellSnapshot(projects: [project], threads: [row], hasOlderSettled: true)
        let detail = ThreadDetail(thread: row, items: [
            TimelineItem(id: "1", kind: .user, text: "Hello", attachments: [raw], raw: raw,
                         sender: .agent(.linked(environment: "private-machine", thread: "private-source", label: "Reviewer"))),
            TimelineItem(id: "2", kind: .tool, text: "private-tool"),
            TimelineItem(id: "tool", kind: .assistant, text: "private-tool-message", raw: ["type": "dynamic_tool"]),
            TimelineItem(id: "3", kind: .assistant, text: "See /api/assets/private-asset?sig=abc"),
            TimelineItem(id: "4", kind: .user, text: "https://host/pair#private-link"),
            TimelineItem(id: "5", kind: .assistant, text: "Authorization: Bearer private-auth")
        ], hasMoreHistory: true, pendingRequests: [raw])
        await cache.save(.shell(shell), owner: owner)
        await cache.save(.thread(detail), owner: owner)

        let cold = WorkspaceCache(root: root)
        let sidebar = await cold.shell(owner)
        XCTAssertEqual(sidebar?.isCached, true)
        XCTAssertEqual(sidebar?.cachedThreadIDs, ["t"])
        XCTAssertEqual(sidebar?.hasOlderSettled, false)
        let saved = await cold.thread("t", owner: owner)
        XCTAssertEqual(saved?.isCached, true)
        XCTAssertEqual(saved?.thread.isRunning, false)
        XCTAssertEqual(saved?.items.map(\.id), ["1", "3", "4", "5"])
        XCTAssertEqual(saved?.items.first?.text, "Hello")
        XCTAssertEqual(saved?.items.first?.sender, .preview("Reviewer"))
        XCTAssertEqual(saved?.items.first?.attachments, [])
        XCTAssertEqual(saved?.pendingRequests, [])
        XCTAssertEqual(saved?.hasMoreHistory, false)
        XCTAssertEqual(saved?.supportsSteer, false)
        let other = await cold.thread("t", owner: WorkspaceCache.Owner("other"))
        XCTAssertNil(other)
        let folder = root.appendingPathComponent(owner.directory)
        for path in try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
            let bytes = try Data(contentsOf: path)
            XCTAssertFalse(String(decoding: bytes, as: UTF8.self).contains("private-"))
        }
    }

    func testColdReplyUsesOnlyTheSameLiveModelAndOptions() async throws {
        let (cache, root) = makeCache()
        let owner = WorkspaceCache.Owner("env")
        let project = Project(id: "p", title: "App", workspaceRoot: "/work")
        let config: JSON = ["providers": [["instanceId": "work", "showInteractionModeToggle": true, "models": [
            ["slug": "swift", "capabilities": ["optionDescriptors": [["type": "boolean", "id": "fast"]]]],
        ]]]]
        let catalog = ProviderCatalog(config: config)
        let choice = ChatSelection(instanceId: "work", model: "swift", runtimeMode: "auto", interactionMode: "plan", options: ["fast": true])
        let thread = ThreadSummary(id: "t", projectId: project.id, title: "Task", runtimeMode: choice.runtimeMode,
                                   interactionMode: choice.interactionMode, modelSelection: choice.modelSelection)
        var live = ThreadDetail(thread: thread)
        await cache.save(.thread(live), owner: owner)
        let cold = await WorkspaceCache(root: root).thread(thread.id, owner: owner)
        let model = try XCTUnwrap(cold?.offlineModel)
        XCTAssertEqual(cold?.thread.runtimeMode, choice.runtimeMode)
        XCTAssertEqual(cold?.thread.interactionMode, choice.interactionMode)
        XCTAssertTrue(model.choice.options.isEmpty)
        let attempt = PendingSend(threadID: thread.id, workspace: nil, message: ComposerDraft(text: "Continue").message)
        let send = OfflineSend(environmentID: "env", attempt: attempt, projectID: project.id, directory: "/work",
                               branch: nil, selection: model.choice, previous: model.choice,
                               cachedModelFingerprint: model.fingerprint)
        XCTAssertEqual(send.resolvedSelection(live, project: project, catalog: catalog), choice)
        live.thread.modelSelection = model.choice.modelSelection
        XCTAssertNil(send.resolvedSelection(live, project: project, catalog: catalog))
    }

    func testPurgeInvalidatesPendingWritesAndOldOwnersOnly() async throws {
        let (cache, _) = makeCache()
        let old = WorkspaceCache.Owner("target")
        let other = WorkspaceCache.Owner("other")
        let shell = ShellSnapshot(projects: [Project(id: "p", title: "Keep")])
        await cache.save(.shell(shell), owner: old)
        await cache.save(.shell(shell), owner: other)
        await cache.save(.shell(ShellSnapshot()), owner: old)
        await cache.rememberSearch("private search", at: .now)
        let submitted = ContinuousClock.now
        try await cache.purge("target")
        await cache.rememberSearch("late search", at: submitted)
        let history = await cache.recentSearches()
        XCTAssertTrue(history.isEmpty)
        await cache.save(.shell(shell), owner: old)
        let fresh = WorkspaceCache.Owner("target")
        await cache.flushPending(fresh)
        let removed = await cache.shell(fresh)
        XCTAssertNil(removed)
        let retained = await cache.shell(other)
        XCTAssertEqual(retained?.projects.first?.title, "Keep")
        await cache.save(.shell(shell), owner: fresh)
        let reopened = await cache.shell(fresh)
        XCTAssertEqual(reopened?.projects.first?.title, "Keep")
        let oldRead = await cache.shell(old)
        XCTAssertNil(oldRead)
    }

    func testOfflineVisibilityKeepsExactTagsAndOnlyTheLineageFieldsItNeeds() async throws {
        let (cache, _) = makeCache()
        let owner = WorkspaceCache.Owner("env")
        let project = Project(id: "p", title: "App")
        let fork = ThreadSummary(id: "fork", projectId: "p", title: "Fork", raw: [
            "tags": ["Private", "private"],
            "lineage": ["parentThreadId": "parent", "relationshipToParent": "fork", "rootThreadId": "root", "extra": "drop"],
            "delegatedFrom": ["environmentId": "other", "threadId": "remote", "title": "Parent", "extra": "drop"]
        ])
        let plain = ThreadSummary(id: "plain", projectId: "p", title: "Plain")
        let sensitive = ThreadSummary(id: "hidden", projectId: "p", title: "Hidden", raw: ["tags": ["https://private"]])
        let child = ThreadSummary(id: "child", projectId: "p", title: "Child", parentThreadId: "fork",
                                  raw: ["lineage": ["sideChat": true]])
        await cache.save(.shell(ShellSnapshot(projects: [project], threads: [fork, plain, sensitive])), owner: owner)
        await cache.save(.thread(ThreadDetail(thread: child)), owner: owner)
        let rows = await cache.shell(owner)?.threads ?? []
        let restored = try XCTUnwrap(rows.first { $0.id == "fork" })
        XCTAssertEqual(restored.raw["tags"], ["Private", "private"])
        XCTAssertEqual(restored.parentThreadId, "parent")
        XCTAssertEqual(restored.raw["lineage"], ["parentThreadId": "parent", "relationshipToParent": "fork", "rootThreadId": "root"])
        XCTAssertEqual(restored.raw["delegatedFrom"], ["environmentId": "other", "threadId": "remote", "title": "Parent"])
        XCTAssertEqual(rows.first { $0.id == "plain" }?.raw["tags"], [])
        XCTAssertEqual(rows.first { $0.id == "hidden" }?.raw["tags"], .null)
        XCTAssertEqual(rows.first { $0.id == "child" }?.raw["lineage"]["sideChat"], true)
        let detail = await cache.thread("child", owner: owner)
        XCTAssertEqual(detail?.thread.parentThreadId, "fork")
    }

    func testLegacyTagsStayUnknownAndRemovalClearsBothSidebarCopies() async throws {
        let (cache, root) = makeCache()
        let owner = WorkspaceCache.Owner("env")
        let folder = root.appendingPathComponent(owner.directory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let old = #"{"projects":[{"id":"p","title":"App","root":""}],"threads":[{"id":"t","project":"p","title":"Old","pinned":false,"settled":false}]}"#
        try Data(old.utf8).write(to: folder.appendingPathComponent("shell"))
        let legacy = await cache.shell(owner)
        XCTAssertEqual(legacy?.threads.first?.raw["tags"], .null)

        let target = ThreadSummary(id: "t", projectId: "p", title: "Remove", raw: ["tags": ["Hidden"]])
        let keep = ThreadSummary(id: "other", projectId: "p", title: "Keep")
        let shell = ShellSnapshot(projects: [Project(id: "p", title: "App")], threads: [target, keep])
        await cache.save(.shell(shell), owner: owner)
        await cache.save(.thread(ThreadDetail(thread: target)), owner: owner)
        await cache.save(.shell(shell), owner: owner)
        await cache.removeThread("t", owner: owner)
        let before = await cache.shell(owner)
        XCTAssertEqual(before?.threads.map(\.id), ["other"])
        await cache.flushPending(owner)
        let after = await cache.shell(owner)
        XCTAssertEqual(after?.threads.map(\.id), ["other"])
        let removed = await cache.thread("t", owner: owner)
        XCTAssertNil(removed)
    }

    func testColdSidebarKeepsOrderingAndSnoozeInputsWithoutSavingRequestDetails() async throws {
        let (cache, root) = makeCache()
        let owner = WorkspaceCache.Owner("env")
        let project = Project(id: "p", title: "App", raw: ["pinnedAt": 11, "archivedAt": 12, "isScratch": true])
        let wire: JSON = [
            "id": "t", "projectId": "p", "title": "Chat", "createdAt": "2026-01-01T00:00:00.123Z",
            "updatedAt": 15, "unsettledAt": 16, "pinnedAt": 17, "pinOrderKey": "a0", "activeOrderKey": "a0V",
            "latestUserMessageAt": 18, "latestRunRequestedAt": 19, "latestRunStartedAt": 20, "latestRunCompletedAt": 21,
            "lastVisitedAt": 10, "settledAt": 22, "settledOverride": "settled", "snoozedAt": 23, "snoozedUntil": 90,
            "pendingGuestMessageCount": 1, "status": "failed",
            "pendingRuntimeRequest": ["kind": "user_input", "createdAt": 20, "id": "private-id", "prompt": "private-text"]
        ]
        let row = try XCTUnwrap(ThreadSummary(wire: wire))
        await cache.save(.shell(ShellSnapshot(projects: [project], threads: [row])), owner: owner)
        let cold = WorkspaceCache(root: root)
        let shell = await cold.shell(owner)
        XCTAssertEqual(shell?.projects.first?.raw["pinnedAt"], 11)
        XCTAssertEqual(shell?.projects.first?.raw["archivedAt"], 12)
        XCTAssertEqual(shell?.projects.first?.isScratch(root: nil), true)
        let restored = try XCTUnwrap(shell?.threads.first)
        for key in ["createdAt", "unsettledAt", "pinnedAt", "pinOrderKey", "activeOrderKey", "latestUserMessageAt",
                    "latestRunRequestedAt", "latestRunStartedAt", "latestRunCompletedAt", "settledOverride", "snoozedAt",
                    "pendingGuestMessageCount"] {
            XCTAssertEqual(restored.raw[key], wire[key], key)
        }
        XCTAssertEqual(restored.raw["pendingRuntimeRequest"], ["kind": "user_input", "createdAt": 20])
        XCTAssertEqual(restored.status, "failed")
        XCTAssertTrue(restored.needsAttention && restored.isUnread && restored.isPinned && restored.isSettled)
        XCTAssertEqual(restored.settledAt, row.settledAt)
        XCTAssertEqual(restored.snoozedUntil, row.snoozedUntil)
        XCTAssertEqual(restored.lastVisitedAt, row.lastVisitedAt)
        let bytes = try Data(contentsOf: root.appendingPathComponent(owner.directory).appendingPathComponent("shell"))
        XCTAssertFalse(String(decoding: bytes, as: UTF8.self).contains("private-"))
    }

    func testLargeSidebarKeepsPinnedAndRecentRowsWithinDiskLimit() async throws {
        let (cache, root) = makeCache()
        let owner = WorkspaceCache.Owner("env")
        let path = String(repeating: "folder/", count: 210)
        let rows = (0..<500).map { index in
            ThreadSummary(id: String(index), projectId: "p", title: "Chat", worktreePath: path,
                          updatedAt: Date(timeIntervalSince1970: Double(index)), isPinned: index == 0)
        }
        await cache.save(.shell(ShellSnapshot(projects: [Project(id: "p", title: "App")], threads: rows)), owner: owner)
        let saved = await cache.shell(owner)
        let ids = try XCTUnwrap(saved?.threads.map(\.id))
        XCTAssertTrue(ids.contains("0") && ids.contains("499"))
        XCTAssertLessThan(ids.count, rows.count)
        let bytes = try Data(contentsOf: root.appendingPathComponent(owner.directory).appendingPathComponent("shell"))
        XCTAssertLessThanOrEqual(bytes.count, 512 * 1024)
    }

    func testRecentWindowIsBoundedAndFlushWritesNewestEdit() async throws {
        let (cache, root) = makeCache()
        let owner = WorkspaceCache.Owner("env")
        for index in 0..<6 {
            let row = ThreadSummary(id: String(index), projectId: "p", title: "Thread")
            await cache.save(.thread(ThreadDetail(thread: row)), owner: owner)
        }
        let row = ThreadSummary(id: "5", projectId: "p", title: "Thread")
        let messages = (0..<100).map { TimelineItem(id: String($0), kind: .assistant, text: "Update") }
        await cache.save(.thread(ThreadDetail(thread: row, items: messages)), owner: owner)
        await cache.flushPending(owner)
        let folder = root.appendingPathComponent(owner.directory)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path).count, 4)
        let saved = await cache.thread("5", owner: owner)
        XCTAssertEqual(saved?.items.count, 80)
        XCTAssertEqual(saved?.items.last?.id, "99")
    }
}
