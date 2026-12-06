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
        XCTAssertEqual(thread.checkout, ["type": "root"])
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
        let key = try XCTUnwrap(ProjectDraft.start(environmentID: environment, projectID: project.id, checkout: root, open: []))
        let saved = ProjectDraft.saved(environmentID: environment, projects: [project])
        XCTAssertEqual(saved.map(\.title), ["Keep this"])
        let resumed = try XCTUnwrap(saved.first)
        XCTAssertNil(resumed.key)
        XCTAssertEqual(resumed.id, ordinary)
        let changed: JSON = ["type": "existing_worktree", "worktreePath": "/other", "branch": "other"]
        var draft = ComposerDrafts.read(environment + "/" + key)
        XCTAssertEqual(draft.workspace, root)
        draft.workspace = changed
        ComposerDrafts.save(draft, for: environment + "/" + key)
        let next = try XCTUnwrap(ProjectDraft.start(environmentID: environment, projectID: project.id, open: []))
        XCTAssertNotEqual(next, key)
        draft.text = "Check this"
        draft.pendingSend = PendingSend(threadID: "pending", workspace: changed, message: draft.message)
        ComposerDrafts.save(draft, for: environment + "/" + key)
        ComposerDrafts.persist()

        ComposerDrafts.save(ComposerDraft(text: "Another draft"), for: environment + "/" + next)
        let all = ProjectDraft.saved(environmentID: environment, projects: [project])
        XCTAssertEqual(Set(all.map(\.key)), [nil, key, next])
        let recovered = try XCTUnwrap(all.first { $0.key == key })
        XCTAssertFalse(recovered.discard(open: []))
        XCTAssertEqual(ComposerDrafts.read(recovered.id), draft)
        XCTAssertEqual(ComposerDrafts.read(ordinary), original)
    }

    @MainActor
    func testSidebarTracksOnlyThisMachinesNewDraftsThroughPromotion() async {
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
        let result = await SidebarList.build(shell: shell, filter: .init(grouping: .project), matches: [], now: Date(),
                                             drafts: sidebar.drafts)
        XCTAssertEqual(result.rows, [.group(.project("p")), .draft(key)])
        XCTAssertEqual(result.drafts[key]?.title, "Updated")
        let page = ChatController(workspace: workspace, project: project, thread: nil)
        sidebar.select(threadID: nil, draft: page)
        XCTAssertEqual(Set(sidebar.drafts.map(\.id)), [key, id + "/new/p"])
        let composer = ComposerViewController()
        composer.configure(draftID: key, rpc: workspace.rpc)
        composer.promoteDraft(to: id + "/thread/t")
        sidebar.select(threadID: "t")
        XCTAssertTrue(sidebar.drafts.isEmpty)
    }

    @MainActor
    func testFreshDraftUsesOrdinaryKeyFirstAndSkipsOpenSlotsWithoutInheritingACheckout() throws {
        let environment = UUID().uuidString
        defer { ComposerDrafts.remove(environmentID: environment) }
        let ordinary = environment + "/new/p"
        XCTAssertNil(ProjectDraft.start(environmentID: environment, projectID: "p", open: []))
        let key = try XCTUnwrap(ProjectDraft.start(environmentID: environment, projectID: "p",
                                                   checkout: ["type": "root"], open: []))
        let id = environment + "/" + key
        let next = try XCTUnwrap(ProjectDraft.start(environmentID: environment, projectID: "p", open: [ordinary, id]))
        XCTAssertNotEqual(next, key)
        XCTAssertEqual(ProjectDraft.start(environmentID: environment, projectID: "p", open: [ordinary]), key)
        XCTAssertEqual(ComposerDrafts.read(id), ComposerDraft())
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
        let project = Project(id: "p", title: "Orbit")
        let id = environment + "/new/p"
        ComposerDrafts.save(ComposerDraft(attachments: [local, shared, pending]), for: id)
        ComposerDrafts.save(ComposerDraft(attachments: [shared]), for: other + "/thread/t/edit")
        ComposerDrafts.persist()
        let selected = try XCTUnwrap(ProjectDraft.saved(environmentID: environment, projects: [project]).first)
        XCTAssertEqual(selected.title, local.name)
        XCTAssertFalse(selected.discard(open: [id]))
        var changed = ComposerDrafts.read(id)
        changed.text = "Added after the picker opened"
        ComposerDrafts.save(changed, for: id)
        XCTAssertFalse(selected.discard(open: []))
        XCTAssertEqual(ComposerDrafts.read(id), changed)

        let message = ComposerDraft(attachments: [pending]).message
        let send = PendingSend(threadID: "t", workspace: nil, message: message)
        ComposerDrafts.save(ComposerDraft(pendingSend: send), for: other + "/thread/t")
        let current = try XCTUnwrap(ProjectDraft.saved(environmentID: environment, projects: [project]).first)
        XCTAssertTrue(current.discard(open: []))
        XCTAssertTrue(ProjectDraft.saved(environmentID: environment, projects: [project]).isEmpty)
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
        let unreadable = "composer.draft." + environment + "/new/p"
        let data = Data("unreadable".utf8)
        UserDefaults.standard.set(data, forKey: unreadable)
        let key = try XCTUnwrap(ProjectDraft.start(environmentID: environment, projectID: "p", open: []))
        ComposerDrafts.save(ComposerDraft(attachments: [file]), for: environment + "/" + key)
        let project = Project(id: "p", title: "Orbit")
        let saved = try XCTUnwrap(ProjectDraft.saved(environmentID: environment, projects: [project]).first)
        XCTAssertFalse(saved.discard(open: []))
        XCTAssertEqual(UserDefaults.standard.data(forKey: unreadable), data)
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.fileURL.path))
    }
}
