import XCTest
@testable import T3Code

final class ReviewTests: XCTestCase {
    func testRoutingWithholdsCommentsFromAnotherAccountAndNeverRepeatsAnUncertainPost() async throws {
        actor Host: ReviewConnection {
            let connection: (socketID: Int, environment: SavedEnvironment)?
            let account: String
            var posts: [JSON] = []

            init(_ route: SavedEnvironment, account: String) {
                connection = (1, route)
                self.account = account
            }

            func call(_ method: String, _ payload: JSON, on socketID: Int) async throws -> JSON {
                switch method {
                case "pullRequests.routing": XCTAssertNil(payload["body"].string)
                case "pullRequests.routingIdentity": XCTAssertEqual(payload, ["host": "example.org"])
                case "pullRequests.comment":
                    posts.append(payload)
                    throw URLError(.networkConnectionLost)
                default: XCTFail("Unexpected \(method)")
                }
                return ["host": "EXAMPLE.ORG", "provider": "github", "accountId": .string(account),
                        "viewer": "same-name", "projectTitle": "Docs", "workspaceRoot": "/docs"]
            }
        }
        let entries = ["origin.invalid", "localhost", "127.0.0.1"].map { host in
            let route = SavedEnvironment(id: host, name: host, baseURL: URL(string: "https://\(host)/")!, isCloud: false,
                                         permissions: ["orchestration:read", "source-control:write"])
            return EnvironmentAuth.Session(environment: route, token: "test", expires: .distantFuture,
                                           reviewRoutingPermission: .readWrite)
        }
        let data = try JSONEncoder().encode(entries)
        let auth = EnvironmentAuth(storageKey: UUID().uuidString, read: { _ in data }, write: { _, _ in XCTFail() })
        let origin = Host(entries[0].environment, account: "a")
        let other = Host(entries[1].environment, account: "b")
        let match = Host(entries[2].environment, account: "a")
        let router = ReviewRouting(auth: auth) { [origin, other, match] }
        let (method, body) = ReviewReply.comment.request(for: try pullRequest(), body: "Check the examples.")
        let op = try XCTUnwrap(ReviewRouting.Operation(method))
        do {
            _ = try await router.call(op, body, from: origin, on: (1, entries[0].environment))
            XCTFail("The post lost its receipt")
        } catch let error as URLError { XCTAssertEqual(error.code, .networkConnectionLost) }
        let counts = await [other.posts.count, match.posts.count, origin.posts.count]
        XCTAssertEqual(counts, [0, 1, 0])
        let post = await match.posts.first
        XCTAssertEqual(post?["expectedAccountId"], "a")
        XCTAssertEqual(post?["body"], body["body"])
    }

    func testPagingKeepsDistinctTrackersAndReplacesOverlappingRows() throws {
        let first: JSON = [
            "projectId": "p", "host": "example.org", "tracker": "jira", "scope": "mobile",
            "key": "1009", "displayKey": "APP-3", "title": "Earlier", "updatedAt": "2026-01-01T00:00:00Z",
        ]
        var updated = first
        updated["title"] = "Updated"
        updated["updatedAt"] = "2026-01-05T00:00:00Z"
        var other = first
        other["host"] = "another.example.org"
        let previous = try XCTUnwrap(ReviewItem(first, kind: .issue))
        let page = try [other, updated].map { try XCTUnwrap(ReviewItem($0, kind: .issue)) }
        let merged = ReviewItem.merged([previous], page: page)
        XCTAssertEqual(merged.map(\.title), ["Updated", "Earlier"])
        let (method, payload) = ReviewReply.note.request(for: merged[0], body: "For staff")
        XCTAssertEqual(method, "issues.comment")
        XCTAssertEqual(payload, [
            "projectId": "p", "host": "example.org", "tracker": "jira", "scope": "mobile",
            "key": "1009", "body": "For staff", "audience": "internal",
        ])
    }

    private func pullRequest() throws -> ReviewItem {
        try XCTUnwrap(ReviewItem([
            "projectId": "project", "host": "example.org", "repository": "org/repo",
            "title": "Update docs", "number": 7,
        ], kind: .pullRequest))
    }

    func testViewedFilesRespectHostStateAndKeepCommitMarksLocal() throws {
        let item = try pullRequest()
        let detail: JSON = ["capabilities": ["viewedFiles": "environment"]]
        let access = ReviewAccess(detail: detail, writable: true)
        XCTAssertNil(ReviewViewedFiles(access: ReviewAccess(detail: [:], writable: true), commit: nil))
        var marks = try XCTUnwrap(ReviewViewedFiles(access: access, commit: nil))
        XCTAssertNil(marks.request(item: item, path: "new.md", viewed: true))
        let result: JSON = ["files": [
            ["path": " new.md ", "state": "viewed"], ["path": "changed.md", "state": "dismissed"],
            ["path": "other.md", "state": "unviewed"],
        ], "truncated": true]
        marks.load(result)
        XCTAssertEqual(marks.paths, [" new.md "])
        XCTAssertTrue(marks.truncated)
        var expected = item.reference
        expected["files"] = [["path": " new.md ", "viewed": false]]
        XCTAssertEqual(marks.request(item: item, path: " new.md ", viewed: false), expected)

        let readOnly = ReviewAccess(detail: ["capabilities": ["viewedFiles": "host"]], writable: false)
        var shared = try XCTUnwrap(ReviewViewedFiles(access: readOnly, commit: nil))
        shared.load(result)
        XCTAssertEqual(shared.paths, marks.paths)
        XCTAssertNil(shared.request(item: item, path: " new.md ", viewed: false))
        var commit = try XCTUnwrap(ReviewViewedFiles(access: access, commit: "abc"))
        commit.set("new.md", viewed: true)
        XCTAssertEqual(commit.paths, ["new.md"])
        XCTAssertNil(commit.request(item: item, path: "new.md", viewed: true))
    }

    func testPullRequestReactionsTargetTheDescriptionOrCommentAndRespectGitCafeReviews() throws {
        let item = try pullRequest()
        let detail: JSON = ["provider": "gitcafe", "capabilities": ["reactions": true]]
        let access = ReviewAccess(detail: detail, writable: true)
        var root = try XCTUnwrap(ReviewReactions(item: item, access: access, source: [:]))
        let add = try XCTUnwrap(root.toggle("heart", item: item))
        XCTAssertEqual(add.method, "pullRequests.setReaction")
        XCTAssertNil(add.payload.object?["subjectId"])
        XCTAssertEqual(add.payload["reacted"], true)
        XCTAssertEqual(root.counts["heart"]?.total, 1)
        XCTAssertEqual(root.toggle("heart", item: item)?.payload["reacted"], false)
        XCTAssertNil(root.counts["heart"])

        var comment: JSON = ["id": "thread-reply", "reactions": [
            ["content": "eyes", "count": 2, "viewerHasReacted": true, "actors": ["Ava"]],
        ]]
        var reply = try XCTUnwrap(ReviewReactions(item: item, access: access, source: comment, isComment: true))
        let remove = try XCTUnwrap(reply.toggle("eyes", item: item))
        XCTAssertEqual(remove.payload["subjectId"], "thread-reply")
        XCTAssertEqual(remove.payload["content"], "eyes")
        XCTAssertEqual(remove.payload["reacted"], false)
        XCTAssertEqual(reply.counts["eyes"]?.total, 1)
        XCTAssertEqual(reply.counts["eyes"]?.actors, ["Ava"])
        comment["kind"] = "review"
        var review = try XCTUnwrap(ReviewReactions(item: item, access: access, source: comment, isComment: true))
        XCTAssertEqual(review.counts["eyes"]?.mine, true)
        XCTAssertNil(review.toggle("eyes", item: item))
    }

    func testIssueReactionsRequireReportedSupportAndWriteAccess() throws {
        let issue = try XCTUnwrap(ReviewItem([
            "projectId": "p", "host": "example.org", "tracker": "github", "scope": "org/repo",
            "key": "9", "displayKey": "#9", "title": "Issue",
        ], kind: .issue))
        let detail: JSON = ["capabilities": ["reactions": true], "reactions": []]
        let access = ReviewAccess(detail: detail, writable: true)
        XCTAssertNil(ReviewReactions(item: issue, access: access, source: ["id": "1"], isComment: true))
        XCTAssertNil(ReviewReactions(item: issue, access: ReviewAccess(detail: detail, writable: false), source: detail))
        var reactions = try XCTUnwrap(ReviewReactions(item: issue, access: access, source: detail))
        let add = try XCTUnwrap(reactions.toggle("rocket", item: issue))
        XCTAssertEqual(add.method, "issues.react")
        var expected = issue.reference
        expected["content"] = "rocket"
        expected["reacted"] = true
        XCTAssertEqual(add.payload, expected)
    }

    func testInlineReviewPinsTheRevisionAndUsesBothSidesOfRenames() throws {
        let item = try pullRequest()
        let patch = try XCTUnwrap(GitPatch.parse("""
            diff --git a/old.md b/new.md
            --- a/old.md
            +++ b/new.md
            @@ -4,2 +9,2 @@
            -removed
            +added
             unchanged
            """).first)
        var pending = PendingReview()
        for row in 1...3 {
            var draft = try XCTUnwrap(ReviewLineDraft(file: patch, row: row, head: "abc"))
            draft.body = "line \(row)"
            pending.save(draft)
        }
        var detail: JSON = [
            "state": "open", "headSha": "abc",
            "capabilities": ["review": ["inlineComment": true, "verdicts": ["approve", "comment"]]],
            "viewerPermissions": ["comment": true, "verdicts": ["comment"]],
        ]
        let access = ReviewAccess(detail: detail, writable: true)
        XCTAssertNil(pending.submission(item: item, access: access, verdict: "approve"))
        let payload = try XCTUnwrap(pending.submission(item: item, access: access, verdict: "comment"))
        XCTAssertEqual(payload["expectedHeadSha"], "abc")
        XCTAssertEqual(payload["comments"][0]["position"], ["kind": "deleted", "oldLine": 4])
        XCTAssertEqual(payload["comments"][1]["position"], ["kind": "added", "newLine": 9])
        XCTAssertEqual(payload["comments"][2], [
            "path": "new.md", "oldPath": "old.md", "body": "line 3",
            "position": ["kind": "context", "side": "right", "oldLine": 5, "newLine": 10],
        ])
        detail["headSha"] = "moved"
        XCTAssertNil(pending.submission(item: item, access: ReviewAccess(detail: detail, writable: true), verdict: "comment"))
        var edited = pending
        edited.comments[0].body = "changed during submission"
        edited.clearSubmitted(pending)
        XCTAssertEqual(edited.comments.map(\.body), ["changed during submission"])
    }

    func testRangeDraftOrdersRowsWithinOneHunkAndRechecksHostSupport() throws {
        let item = try pullRequest()
        let patch = try XCTUnwrap(GitPatch.parse("""
            diff --git a/old b/new
            --- a/old
            +++ b/new
            @@ -4,2 +9,2 @@
             unchanged
            -removed
            +added
            @@ -25 +30 @@
            +elsewhere
            """).first)
        XCTAssertNil(ReviewLineDraft(file: patch, row: 1, through: 5, head: "abc"))
        XCTAssertNil(ReviewLineDraft(file: patch, row: 0, through: 2, head: "abc"))
        var draft = try XCTUnwrap(ReviewLineDraft(file: patch, row: 2, through: 1, head: "abc"))
        draft.body = "Check this"
        XCTAssertEqual(draft.payload["startPosition"], ["kind": "context", "side": "left", "oldLine": 4, "newLine": 9])
        XCTAssertEqual(draft.payload["position"], ["kind": "deleted", "oldLine": 5])
        XCTAssertEqual(draft.payload["oldPath"], "old")
        let restored = try JSONDecoder().decode(ReviewLineDraft.self, from: JSONEncoder().encode(draft))
        let pending = PendingReview(comments: [restored])
        var detail: JSON = [
            "state": "open", "headSha": "abc",
            "capabilities": ["review": ["inlineComment": true, "verdicts": ["comment"]]],
            "viewerPermissions": ["comment": true, "verdicts": ["comment"]],
        ]
        func submit() -> JSON? {
            pending.submission(item: item, access: ReviewAccess(detail: detail, writable: true), verdict: "comment")
        }
        XCTAssertNil(submit())
        detail["capabilities"]["review"]["rangeComment"] = true
        XCTAssertEqual(submit()?["comments"][0], draft.payload)
        let moved = try XCTUnwrap(ReviewLineDraft(file: patch, row: 3, through: 3, head: "def", replacing: draft))
        XCTAssertEqual(moved.id, draft.id)
        XCTAssertEqual(moved.body, draft.body)
        XCTAssertNil(moved.payload.object?["startPosition"])
    }

    func testGuideHidesOldCodeAndIgnoresFailuresForAnotherRevision() {
        var result: JSON = [
            "guide": ["headSha": "old", "stops": [[
                "title": "Read this", "excerpts": [["path": "a", "side": "old", "start": 1, "end": 3]],
            ]]],
            "run": ["_tag": "Failed", "headSha": "old", "detail": "Try again"],
            "currentHeadSha": "new",
        ]
        let stale = ReviewGuide(result)
        XCTAssertEqual(stale.stops.count, 1)
        XCTAssertFalse(stale.current)
        XCTAssertTrue(stale.excerpts(at: 0).isEmpty)
        XCTAssertNil(stale.failure)
        result["currentHeadSha"] = "old"
        XCTAssertTrue(ReviewGuide(result).current)
        XCTAssertEqual(ReviewGuide(result).excerpts(at: 0).first?.location, ReviewLocation(path: "a", old: true, line: 1, end: 3))
        XCTAssertEqual(ReviewGuide(result).failure, "Try again")
        result["run"]["_tag"] = "Running"
        XCTAssertTrue(ReviewGuide(result).running)
        result["currentHeadSha"] = .null
        XCTAssertFalse(ReviewGuide(result).current)
    }

    func testGuideExcerptUsesTheRequestedSideAndKeepsTheReplacementTogether() throws {
        let file = try XCTUnwrap(GitPatch.parse("""
            diff --git a/a b/a
            @@ -4,2 +9,2 @@
            -removed
            +added
             unchanged
            """).first)
        let old = ReviewLocation(path: "a", old: true, line: 4)
        let new = ReviewLocation(path: "a", old: false, line: 9)
        XCTAssertEqual(old.row(in: file), 1)
        XCTAssertEqual(new.row(in: file), 2)
        XCTAssertEqual(old.preview(in: file), new.preview(in: file))
        XCTAssertTrue(new.preview(in: file)?.contains("removed") == true)
        XCTAssertTrue(new.preview(in: file)?.contains("added") == true)
        XCTAssertNil(ReviewLocation(path: "a", old: true, line: 9).row(in: file))
        XCTAssertEqual(ReviewLocation(path: "a", old: true, line: 5).row(in: file), 3)
    }

    func testGuidePagesToRenamesAndReadsWithheldFilesOnlyWhenOpened() async throws {
        actor Pages {
            var requests: [JSON] = []

            func load(_ input: JSON) throws -> ReviewChangesPage {
                requests.append(input)
                if input == [:] {
                    let omitted = ReviewChangesPage.File(path: "big", additions: 8000, deletions: 0, patch: nil)
                    return ReviewChangesPage(files: [omitted], cursor: "next", truncated: true, canLoadOmitted: true)
                }
                let large = input == ["path": "big"]
                let path = large ? "big" : "new"
                let patch = try XCTUnwrap(GitPatch.parse("""
                    diff --git a/old b/\(path)
                    --- a/old
                    +++ b/\(path)
                    @@ -1 +1 @@
                    +text
                    """).first)
                let file = ReviewChangesPage.File(path: path, additions: 1, deletions: 0, patch: patch)
                return ReviewChangesPage(files: [file], cursor: nil, truncated: false, canLoadOmitted: false)
            }
        }
        let pages = Pages()
        let lookup = ReviewFileLookup(reference: [:]) { try await pages.load($0) }
        let old = ReviewLocation(path: "old", line: 1)
        let big = ReviewLocation(path: "big", line: 1)
        let snippets = try await lookup.previews([old, big])
        XCTAssertEqual(snippets[old], "+ text")
        XCTAssertNil(snippets[big])
        let previewRequests = await pages.requests
        XCTAssertEqual(previewRequests, [[:], ["cursor": "next"]])
        let opened = try await lookup.file(big.path)
        XCTAssertEqual(opened.first?.path, "big")
        let requests = await pages.requests
        XCTAssertEqual(requests, previewRequests + [["path": "big"]])
    }

    func testPostedCommentEditsRespectExplicitDenialsAndExcludeReviewSummaries() {
        let detail: JSON = ["viewer": "Ava", "capabilities": ["edit": ["comment": true]]]
        let access = ReviewAccess(detail: detail, writable: true)
        var comment: JSON = ["id": "1", "kind": "review-comment", "author": ["login": "ava"]]
        XCTAssertTrue(access.canEditComment(comment))
        XCTAssertFalse(ReviewAccess(detail: detail, writable: false).canEditComment(comment))
        comment["canEdit"] = false
        XCTAssertFalse(access.canEditComment(comment))
        comment["canEdit"] = true
        comment["kind"] = "review"
        XCTAssertFalse(access.canEditComment(comment))
    }

    func testStackMergeRequiresFreshMembershipAndPinsOnlyOpenLayersThroughSelection() throws {
        let item = try pullRequest()
        let detail: JSON = [
            "state": "open", "headSha": "target", "mergeCapabilities": ["merge": false, "squash": true],
            "capabilities": ["stacks": true, "stackActions": true, "actions": ["merge"], "mergeMethods": ["merge", "squash"]],
            "viewerPermissions": ["actions": ["merge"]],
        ]
        let access = ReviewAccess(detail: detail, writable: true)
        let stack: JSON = ["number": 12, "base": "main", "layers": [
            ["number": 5, "state": "merged"],
            ["number": 6, "state": "open", "headSha": "base"],
            ["number": 7, "state": "open", "headSha": "target"],
            ["number": 8, "state": "open", "headSha": "later"],
        ]]
        XCTAssertTrue(access.mutations(item: item, stack: nil).isEmpty)
        XCTAssertTrue(ReviewAccess(detail: detail, writable: false).mutations(item: item, stack: stack).isEmpty)
        let actions = access.mutations(item: item, stack: stack)
        XCTAssertEqual(actions.count, 1)
        let payload = try XCTUnwrap(actions.first?.payload)
        XCTAssertEqual(payload["mergeMethod"], "squash")
        XCTAssertEqual(payload["expectedHeadSha"], "target")
        XCTAssertEqual(payload["stackNumber"], 12)
        XCTAssertEqual(payload["expectedStackHeads"], [
            ["number": 6, "headSha": "base"], ["number": 7, "headSha": "target"],
        ])
    }

    func testIssueAssignmentPreservesNewHostPicksAndUsesTrackerIDsOnlyForAdditions() {
        let result = ReviewAccess.updatedIssueValues(field: "assignees",
            existing: [["login": "Ava"], ["login": "Ben"], ["login": "AddedElsewhere"]],
            edits: [
                "ava": (["login": "ava", "id": "1"], false),
                "ben": (["login": "ben", "id": "2"], true),
                "kai": (["login": "kai", "id": "3"], true),
            ])
        XCTAssertEqual(result, ["Ben", "AddedElsewhere", "3"])
    }
}
