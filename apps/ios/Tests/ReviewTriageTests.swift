import XCTest
@testable import T3Code

final class ReviewTriageTests: XCTestCase {
    func testTriageUsesScratchAndKeepsTheMachineSpecificPromptIntact() async throws {
        let prompt = "Read [triage-playbook.md](/tmp/session/triage-playbook.md). "
        let client: JSON = ["surface": "mobile", "os": "iOS"]
        var openedScratch = false
        let draft = try await ReviewTriage.prepare(client: client) { method, input in
            if method == "projects.ensureScratch" {
                XCTAssertEqual(input, [:])
                openedScratch = true
                return ["projectId": "scratch"]
            }
            XCTAssertTrue(openedScratch)
            XCTAssertEqual(method, "server.prepareTriage")
            XCTAssertEqual(input, ["client": client])
            return ["prompt": .string(prompt)]
        }
        XCTAssertEqual(draft.projectID, "scratch")
        XCTAssertEqual(draft.prompt, prompt)
    }

    func testForkCheckoutUsesTheURLAndTheActualLocalBranch() async throws {
        let item = try XCTUnwrap(ReviewItem([
            "projectId": "p", "host": "git.example", "repository": "owner/repo", "number": 8,
            "title": "Fix", "url": "https://git.example/owner/repo/pull/8",
        ], kind: .pullRequest))
        let operate: Set<String> = ["orchestration:operate"]
        XCTAssertNil(item.draftCheckout(branch: "feature", permissions: operate))
        XCTAssertNil(item.draftCheckout(branch: "feature", permissions: ["source-control:write"]))
        let selection = try XCTUnwrap(item.draftCheckout(branch: "feature", permissions: operate.union(["source-control:write"])))
        let workspace = try await ReviewTriage.checkout(selection, cwd: "/repo") { request in
            XCTAssertEqual(request, ["cwd": "/repo", "reference": "https://git.example/owner/repo/pull/8", "mode": "worktree"])
            return ["branch": "fork/feature", "worktreePath": "/review", "isOnPullRequestHead": true]
        }
        XCTAssertEqual(workspace, ["type": "existing_worktree", "branch": "fork/feature", "worktreePath": "/review"])
        for invalid: JSON in [
            ["branch": "old", "worktreePath": "/dirty", "isOnPullRequestHead": false],
            ["branch": "feature", "worktreePath": .null],
        ] {
            do {
                _ = try await ReviewTriage.checkout(selection, cwd: "/repo") { _ in invalid }
                XCTFail("Must not send in an unrelated checkout")
            } catch is ReviewTriage.Failure {}
        }
    }

    func testIssueLinksKeepTheReadingProjectButLookUpThreadsAcrossProjects() throws {
        let issue: JSON = [
            "projectId": "tracker-project", "host": "corp.example", "tracker": "jira", "scope": "APP",
            "key": "1002", "displayKey": "APP-4", "title": "Crash", "url": "https://corp.example/APP-4",
        ]
        let links = ReviewItem.linked(in: ["issues": [issue]], projectID: "code-project")
        let item = try XCTUnwrap(links.first)
        XCTAssertEqual(item.reference["projectId"], "tracker-project")
        XCTAssertEqual(item.linkedThreadsInput, ["host": "corp.example", "tracker": "jira", "scope": "APP", "key": "1002"])
        let command = try XCTUnwrap(item.linkCommand(threadID: "t", link: true))
        XCTAssertEqual(command["projectId"], "tracker-project")
        XCTAssertEqual(command["displayKey"], "APP-4")
        XCTAssertEqual(command["key"], "1002")
        let unlink = try XCTUnwrap(item.linkCommand(threadID: "t", link: false))
        XCTAssertEqual(unlink["type"], "thread.issue.unlink")
        XCTAssertNil(unlink.object?["projectId"])
    }

    func testReopenedDraftOnlyLinksIfTheSentMessageStillNamesTheReview() throws {
        let item = try XCTUnwrap(ReviewItem([
            "projectId": "p", "host": "git.example:8443", "repository": "org/repo", "number": 9,
            "title": "Update", "url": "https://git.example:8443/org/repo/pull/9",
        ], kind: .pullRequest))
        let saved = try JSONEncoder().encode(item)
        let restored = try JSONDecoder().decode(ReviewItem.self, from: saved)
        XCTAssertNil(restored.linkAfterSend(threadID: "t", text: "Something else"))
        XCTAssertNil(restored.linkAfterSend(threadID: "t", text: item.prompt + "0"))
        let command = try XCTUnwrap(restored.linkAfterSend(threadID: "t", text: item.prompt + "\n\nCheck the diff."))
        XCTAssertEqual(command["host"], "git.example:8443")
        XCTAssertEqual(command["threadId"], "t")
        XCTAssertEqual(command["type"], "thread.pull-request.link")
    }

    @MainActor
    func testReopeningReviewComposerKeepsCheckoutAndReturnMenu() throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Review", baseURL: URL(string: "https://example.invalid")!,
                                           isCloud: false, permissions: ["orchestration:read", "orchestration:operate", "source-control:write"])
        let workspace = WorkspaceController(environment: environment)
        defer {
            workspace.stop()
            ComposerViewController.removeDrafts(environmentID: environment.id)
        }
        let project = Project(id: "p", title: "Orbit")
        let review = try XCTUnwrap(ReviewItem([
            "projectId": "p", "host": "git.example", "repository": "org/repo", "number": 9,
            "title": "Update", "url": "https://git.example/org/repo/pull/9",
        ], kind: .pullRequest))
        let checkout = try XCTUnwrap(review.draftCheckout(branch: "topic", permissions: environment.permissions))
        let chat = ChatController(workspace: workspace, project: project, thread: nil)
        chat.loadViewIfNeeded()
        try chat.composer.prefill(review.prompt)
        chat.selectedWorkspace = checkout
        chat.composer.reviewOrigin = review

        let reopened = ChatController(workspace: workspace, project: project, thread: nil)
        reopened.loadViewIfNeeded()
        XCTAssertEqual(reopened.selectedWorkspace, checkout)
        XCTAssertEqual(reopened.reviewOrigin, review)
        XCTAssertEqual(reopened.reviewActions().count, 1)
    }

    func testThreadMenuOmitsDismissedStackMembersAndReadsLegacyLinks() throws {
        let pr: JSON = [
            "repository": "org/repo", "number": 7, "url": "https://git.example:8443/org/repo/-/merge_requests/7",
        ]
        var hidden = pr
        hidden["source"] = "stack-dismissed"
        XCTAssertTrue(ReviewItem.linked(in: ["pullRequests": [hidden], "linkedPullRequest": pr], projectID: "p").isEmpty)
        let legacy = try XCTUnwrap(ReviewItem.linked(in: ["linkedPullRequest": pr], projectID: "p").first)
        XCTAssertEqual(legacy.key, "!7")
        XCTAssertEqual(legacy.linkedThreadsInput, [
            "projectId": "p", "host": "git.example:8443", "repository": "org/repo", "number": 7,
        ])
        XCTAssertNil(legacy.linkCommand(threadID: "t", link: true)?.object?["projectId"])
    }
}
