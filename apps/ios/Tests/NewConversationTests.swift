import XCTest
@testable import T3Code

final class NewConversationTests: XCTestCase {
    func testNoProjectWaitsForTheLiveProjectOnAnEmptyMachine() async throws {
        let id = try await Project.ensureScratchID { _, _ in ["projectId": "scratch"] }
        let other = Project(id: "other", title: "No project", workspaceRoot: "/repo")
        let scratch = Project(id: id, title: "Renamed", workspaceRoot: #"C:\Users\me\scratch"#)
        let updates = AsyncThrowingStream<ShellSnapshot, Error> { stream in
            stream.yield(ShellSnapshot(projects: [Project(id: id, title: "Old")], isCached: true))
            stream.yield(ShellSnapshot())
            stream.yield(ShellSnapshot(projects: [other]))
            stream.yield(ShellSnapshot(projects: [other, scratch]))
            stream.finish()
        }
        let project = try await Project.scratch(id, in: updates)
        XCTAssertEqual(project, scratch)
        let catalog = ProviderCatalog(config: [
            "scratchWorkspaceRoot": "c:/users/me/scratch/", "settings": ["defaultThreadEnvMode": "worktree"]
        ])
        XCTAssertFalse(catalog.prefersWorktree(for: project))
        XCTAssertTrue(catalog.prefersWorktree(for: other))
    }

    func testSameCheckoutUsesTheFolderEvenWhenTheProjectDefaultsToNewWorktrees() {
        var thread = ThreadSummary(id: "t", projectId: "p", title: "Source", branch: "main")
        XCTAssertEqual(thread.checkout, ["type": "root", "expectedBranch": "main"])
        thread.worktreePath = "/work/topic"
        thread.branch = "topic"
        XCTAssertEqual(thread.checkout, ["type": "existing_worktree", "worktreePath": "/work/topic", "branch": "topic"])
        thread.branch = nil
        XCTAssertEqual(thread.checkout, ["type": "existing_worktree", "worktreePath": "/work/topic"])
    }

    @MainActor
    func testFreshDraftLeavesProjectAndPendingCheckoutDraftsRecoverableWithoutTheSourceThread() throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let project = Project(id: "p", title: "Orbit")
        let ordinary = environment + "/new/p"
        let original = ComposerDraft(text: "Keep this", workspace: ["type": "worktree", "baseRef": "main"])
        ComposerDrafts.save(original, for: ordinary)

        let root: JSON = ["type": "root"]
        let key = try XCTUnwrap(SavedDraft.start(environmentID: environment, projectID: project.id, checkout: root, open: []))
        let resumed = try XCTUnwrap(SavedDraft.read(ordinary, environmentID: environment))
        XCTAssertEqual(resumed.preview.title, "Keep this")
        XCTAssertEqual(resumed.preview.target, .project(project.id, key: nil))
        XCTAssertNil(SavedDraft.read(environment + "/" + key, environmentID: environment))
        let changed: JSON = ["type": "existing_worktree", "worktreePath": "/other", "branch": "other"]
        var draft = try ComposerDrafts.read(environment + "/" + key)
        XCTAssertEqual(draft.workspace, root)
        draft.workspace = changed
        ComposerDrafts.save(draft, for: environment + "/" + key)
        let next = try XCTUnwrap(SavedDraft.start(environmentID: environment, projectID: project.id, open: []))
        XCTAssertNotEqual(next, key)
        draft.text = "Check this"
        draft.pendingSend = PendingSend(threadID: "pending", workspace: changed, message: draft.message)
        ComposerDrafts.save(draft, for: environment + "/" + key)
        ComposerDrafts.persist()

        ComposerDrafts.save(ComposerDraft(text: "Another draft"), for: environment + "/" + next)
        let recovered = try XCTUnwrap(SavedDraft.read(environment + "/" + key, environmentID: environment))
        XCTAssertEqual(recovered.preview.target, .project(project.id, key: key))
        XCTAssertNotNil(SavedDraft.read(environment + "/" + next, environmentID: environment))
        XCTAssertFalse(recovered.discard(open: []))
        XCTAssertEqual(try ComposerDrafts.read(recovered.preview.id), draft)
        XCTAssertEqual(try ComposerDrafts.read(ordinary), original)
    }

    @MainActor
    func testSidebarTracksOnlyThisMachinesDraftsThroughPromotion() async throws {
        let id = UUID().uuidString
        let host = SavedEnvironment(id: id, name: "Desk", baseURL: URL(string: "https://example.invalid")!,
                                    isCloud: true, permissions: ["orchestration:read", "orchestration:operate"])
        let project = Project(id: "p", title: "Orbit")
        let key = id + "/checkout/0/p"
        let other = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: id); ComposerDrafts.remove(environmentID: other) }
        ComposerDrafts.save(.init(text: "First"), for: key)
        ComposerDrafts.save(.init(text: "Other"), for: other + "/checkout/0/p")
        let workspace = WorkspaceController(environment: host)
        defer { workspace.stop() }
        let sidebar = workspace.sidebar
        XCTAssertEqual(sidebar.drafts.map(\.id), [key])
        ComposerDrafts.save(.init(text: "Updated"), for: key)
        ComposerDrafts.persist()
        let shell = ShellSnapshot(projects: [project], isCached: true)
        sidebar.display(shell)
        let result = await SidebarList.build(shell: shell, filter: .init(grouping: .project), matches: [], now: Date(),
                                             drafts: sidebar.drafts)
        XCTAssertEqual(result.rows, [.group(.project("p")), .draft(key)])
        XCTAssertEqual(result.drafts[key]?.title, "Updated")
        let page = ChatController(workspace: workspace, project: project, thread: nil)
        sidebar.select(threadID: nil, draft: page)
        XCTAssertEqual(Set(sidebar.drafts.map(\.id)), [key, id + "/new/p"])
        let composer = ComposerViewController()
        composer.configure(draftID: key, rpc: workspace.rpc)
        try composer.acknowledge(ComposerDraft().message, movingTo: id + "/thread/t")
        sidebar.select(threadID: "t")
        XCTAssertEqual(sidebar.drafts.map(\.target), [.reply("t")])
    }

    @MainActor
    func testReaddingTheSameFolderCannotRedirectASavedDraftOrItsUnconfirmedSend() async throws {
        let id = UUID().uuidString
        let file = try ComposerAttachment.paste("original", name: "notes.txt")
        defer { ComposerDrafts.remove(environmentID: id); file.remove() }
        let key = id + "/new/old"
        let message = DraftMessage(text: "Original", attachments: [file], freshContext: false)
        let pending = PendingSend(threadID: "attempt", workspace: nil, message: message)
        ComposerDrafts.save(.init(text: "Edited", pendingSend: pending), for: key)
        ComposerDrafts.persist()

        let saved = try XCTUnwrap(SavedDraft.read(key, environmentID: id))
        let original = Project(id: "old", title: "Repo", workspaceRoot: "/repo")
        let before = await SidebarList.build(shell: .init(projects: [original]), filter: .init(grouping: .project),
                                             matches: [], now: Date(), drafts: [saved.preview])
        XCTAssertEqual(before.rows, [.group(.project("old")), .draft(key)])
        var replacement = original
        replacement.id = "new"
        let shell = ShellSnapshot(projects: [replacement])
        let list = await SidebarList.build(shell: shell, filter: .init(grouping: .project), matches: [], now: Date(),
                                           drafts: [saved.preview])
        XCTAssertEqual(list.rows, [.group(.drafts), .draft(key), .group(.project("new"))])
        XCTAssertEqual(saved.messages.map(\.text), ["Original", "Edited"])
        XCTAssertEqual(saved.messages.first?.attachments, [file])
        XCTAssertFalse(saved.canCopy)
        XCTAssertFalse(saved.discard(open: []))
        XCTAssertEqual(try ComposerDrafts.read(key).pendingSend, pending)
        XCTAssertEqual(try ComposerDrafts.read(id + "/new/new"), ComposerDraft())
    }

    @MainActor
    func testCopyKeepsIndependentFilesAndLeavesTheOldDestinationBehind() async throws {
        let environment = UUID().uuidString
        let original = environment + "/new/removed"
        let destination = environment + "/new/current"
        let file = try ComposerAttachment.paste("Keep this", name: "notes.txt")
        defer { ComposerDrafts.remove(environmentID: environment); file.remove() }
        let choice = ChatSelection(instanceId: "old", model: "old", runtimeMode: "full-access")
        let draft = ComposerDraft(text: "Review", attachments: [file], choice: choice, freshContext: true,
                                  workspace: ["type": "existing_worktree", "worktreePath": "/old"])
        ComposerDrafts.save(draft, for: original)
        let copy = try await draft.message.independentDraft()
        ComposerDrafts.save(copy, for: destination)
        let attachment = try XCTUnwrap(copy.attachments.first)
        XCTAssertEqual(copy, ComposerDraft(text: draft.text, attachments: [attachment]))
        XCTAssertNotEqual(file.id, attachment.id)
        XCTAssertEqual(file.name, attachment.name)
        XCTAssertEqual(file.pastedText, attachment.pastedText)
        XCTAssertTrue(try XCTUnwrap(SavedDraft.read(original, environmentID: environment)).discard(open: []))
        XCTAssertEqual(try Data(contentsOf: attachment.fileURL), Data("Keep this".utf8))
    }

    @MainActor
    func testFreshDraftUsesOrdinaryKeyFirstAndSkipsOpenSlotsWithoutInheritingACheckout() throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let ordinary = environment + "/new/p"
        XCTAssertNil(try SavedDraft.start(environmentID: environment, projectID: "p", open: []))
        let key = try XCTUnwrap(SavedDraft.start(environmentID: environment, projectID: "p",
                                                 checkout: ["type": "root"], open: []))
        let id = environment + "/" + key
        let next = try XCTUnwrap(SavedDraft.start(environmentID: environment, projectID: "p", open: [ordinary, id]))
        XCTAssertNotEqual(next, key)
        XCTAssertEqual(try SavedDraft.start(environmentID: environment, projectID: "p", open: [ordinary]), key)
        XCTAssertEqual(try ComposerDrafts.read(id), ComposerDraft())
    }

    @MainActor
    func testDiscardRechecksOpenAndChangedDraftsAndKeepsFilesUsedByOtherMessages() throws {
        let environment = UUID().uuidString
        let other = UUID().uuidString
        let local = try ComposerAttachment.paste("local", name: "local.txt")
        let shared = try ComposerAttachment.paste("shared", name: "shared.txt")
        let pending = try ComposerAttachment.paste("pending", name: "pending.txt")
        defer {
            ComposerDrafts.remove(environmentID: environment)
            ComposerDrafts.remove(environmentID: other)
            [local, shared, pending].forEach { $0.remove() }
        }
        let id = environment + "/new/p"
        ComposerDrafts.save(ComposerDraft(attachments: [local, shared, pending]), for: id)
        ComposerDrafts.save(ComposerDraft(attachments: [shared]), for: other + "/thread/t/edit")
        ComposerDrafts.persist()
        let selected = try XCTUnwrap(SavedDraft.read(id, environmentID: environment))
        XCTAssertEqual(selected.preview.title, local.name)
        XCTAssertFalse(selected.discard(open: [id]))
        var changed = try ComposerDrafts.read(id)
        changed.text = "Added after the picker opened"
        ComposerDrafts.save(changed, for: id)
        XCTAssertFalse(selected.discard(open: []))
        XCTAssertEqual(try ComposerDrafts.read(id), changed)

        let message = ComposerDraft(attachments: [pending]).message
        let send = PendingSend(threadID: "t", workspace: nil, message: message)
        ComposerDrafts.save(ComposerDraft(pendingSend: send), for: other + "/thread/t")
        let current = try XCTUnwrap(SavedDraft.read(id, environmentID: environment))
        XCTAssertTrue(current.discard(open: []))
        XCTAssertNil(SavedDraft.read(id, environmentID: environment))
        XCTAssertFalse(FileManager.default.fileExists(atPath: local.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: shared.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: pending.fileURL.path))
    }

    @MainActor
    func testUnreadableDraftIsNeverReusedOrAssumedToHaveNoAttachments() throws {
        let environment = UUID().uuidString
        let file = try ComposerAttachment.paste("draft", name: "draft.txt")
        defer {
            ComposerDrafts.remove(environmentID: environment)
            file.remove()
        }
        let unreadable = environment + "/new/p"
        let data = Data("unreadable".utf8)
        try DraftStore.open().write([unreadable: data])
        let key = try XCTUnwrap(SavedDraft.start(environmentID: environment, projectID: "p", open: []))
        ComposerDrafts.save(ComposerDraft(attachments: [file]), for: environment + "/" + key)
        let saved = try XCTUnwrap(SavedDraft.read(environment + "/" + key, environmentID: environment))
        XCTAssertFalse(saved.discard(open: []))
        XCTAssertEqual(try DraftStore.open().read(unreadable), data)
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.fileURL.path))
    }
}
