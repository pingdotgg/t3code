import XCTest
@testable import T3Code

final class ReviewListTests: XCTestCase {
    func testInboxMigrationKeepsScopedViewsAndNeverSendsASavedSearchToANewMachine() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = ReviewSavedViews.inboxKey(kind: .pullRequest)
        let machines: Set<String> = ["studio", "laptop", "builder"]
        func inbox(_ enabled: Set<String>) -> ReviewSavedViews {
            .inbox(kind: .pullRequest, machines: enabled, paired: machines, defaults: defaults)
        }

        var legacy = ReviewSavedViews()
        legacy.current.scope = .machine("studio")
        legacy.save("Studio work")
        legacy.current = ReviewListFilters(query: "private project")
        legacy.save("Across both")
        let ids = ["laptop", "studio"].map { Data($0.utf8).base64EncodedString() }
        let oldKey = "reviewInbox." + ids.joined(separator: ".") + ".pullRequests"
        legacy.persist(oldKey, defaults: defaults)

        var expanded = inbox(machines)
        XCTAssertEqual(expanded.views.map(\.name), ["Studio work", "Across both"])
        XCTAssertEqual(expanded.current.query, "")
        XCTAssertTrue(inbox(["builder"]).views.isEmpty)
        expanded.apply(try XCTUnwrap(expanded.views.first))
        expanded.persist(key, defaults: defaults)
        XCTAssertEqual(inbox(["studio", "builder"]).selected?.name, "Studio work")
        XCTAssertEqual(inbox(["laptop", "builder"]).current.scope, .machine("studio"))

        ReviewSavedViews.remove(environmentID: "laptop", defaults: defaults)
        let remaining = inbox(["studio", "builder"])
        XCTAssertEqual(remaining.views.map(\.name), ["Studio work"])
        XCTAssertEqual(remaining.current.scope, .machine("studio"))
        XCTAssertNil(defaults.data(forKey: oldKey))
    }

    func testSavedRepositoryViewKeepsSiblingProjectsAndRequiresItsOriginalMachine() throws {
        func source(_ id: String) -> ReviewSource {
            let host = SavedEnvironment(id: id, name: id, baseURL: URL(string: "https://example.invalid")!,
                                        isCloud: false, permissions: ["orchestration:read"])
            let projects = ["app", "kit", "other"].map { name in
                Project(id: name, title: name, raw: ["repositoryIdentity": ["canonicalKey": name == "other" ? "other" : "repo"]])
            }
            return ReviewSource(rpc: RPCClient(environmentID: id), environment: host, projectIDs: nil, name: id,
                                projects: Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) }))
        }
        var saved = ReviewSavedViews()
        saved.enter(.init(machine: "studio", id: "app", match: .repository))
        saved.save("Both checkouts")
        saved.current.scope = .machine("laptop")
        var restored = try JSONDecoder().decode(ReviewSavedViews.self, from: JSONEncoder().encode(saved))
        restored.apply(try XCTUnwrap(restored.selected))
        let laptop = source("laptop")
        let matches = ReviewSource.matching(restored.current.scope, in: [laptop, source("studio")])
        XCTAssertEqual(matches.map(\.projectIDs), [["app", "kit"], ["app", "kit"]])
        XCTAssertTrue(ReviewSource.matching(restored.current.scope, in: [laptop]).isEmpty)
        restored.enter(nil)
        XCTAssertNil(restored.current.scope)
        XCTAssertEqual(restored.views, saved.views)
    }

    func testRestoresEditedViewWithinItsEnvironmentProjectAndList() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = ReviewSavedViews.key(environmentID: "a", projectID: "p", kind: .pullRequest)
        let remote = ReviewSavedViews.key(environmentID: "a.b", projectID: "p", kind: .pullRequest)
        var saved = ReviewSavedViews()
        saved.current.query = "  fix label:bug "
        saved.current.labels = ["docs", "urgent"]
        saved.save(" Queue ")
        let id = try XCTUnwrap(saved.selected?.id)
        XCTAssertFalse(saved.modified)
        XCTAssertNotNil(saved.nameError(" queue ", renaming: false))
        XCTAssertNil(saved.nameError("queue", renaming: true))
        XCTAssertNotNil(saved.nameError(String(repeating: "😀", count: 41), renaming: false))
        saved.current.labels = ["urgent", "docs"]
        saved.current.query = "fix label:bug"
        XCTAssertFalse(saved.modified)
        saved.current.sort = "oldest"
        saved.save("Triage", renaming: true)
        saved.persist(key, defaults: defaults)
        saved.persist(remote, defaults: defaults)

        var restored = ReviewSavedViews.load(key, defaults: defaults)
        XCTAssertEqual(restored.selected?.name, "Triage")
        XCTAssertEqual(restored.selected?.id, id)
        XCTAssertTrue(restored.modified)
        XCTAssertEqual(restored.current.sort, "oldest")
        restored.apply(try XCTUnwrap(restored.selected))
        XCTAssertEqual(restored.current.sort, "updated")
        XCTAssertEqual(restored.current.query, "fix label:bug")
        restored.current.state = "closed"
        restored.update()
        XCTAssertEqual(restored.selected?.filters.state, "closed")
        XCTAssertFalse(restored.modified)
        restored.delete()
        XCTAssertNil(restored.selected)
        XCTAssertEqual(restored.current.state, "closed")
        XCTAssertTrue(restored.views.isEmpty)

        for other in [ReviewSavedViews.key(environmentID: "a", projectID: "p", kind: .issue),
                      ReviewSavedViews.key(environmentID: "a", projectID: "other", kind: .pullRequest)] {
            XCTAssertEqual(ReviewSavedViews.load(other, defaults: defaults), ReviewSavedViews())
        }
        ReviewSavedViews.remove(environmentID: "a", defaults: defaults)
        XCTAssertEqual(ReviewSavedViews.load(key, defaults: defaults), ReviewSavedViews())
        XCTAssertEqual(ReviewSavedViews.load(remote, defaults: defaults), saved)
    }

    func testPullRequestQueryMergesGroupsAndMenuChangesReplaceOnlyTheirTypedQualifier() {
        var filters = ReviewListFilters()
        filters.sort = "oldest"
        filters.labels = ["Docs"]
        filters.values = [.checks: "passing", .draft: "only"]
        filters.query = #"is:pr repo:org/repo fix label:docs label:"needs, triage",bug area:web,ios -label:hold author:@me -is:draft review:changes_requested checks:passing status:failure"#
        let input = filters.request(.pullRequest, projectID: "p")
        XCTAssertEqual(input["projectId"], "p")
        XCTAssertEqual(input["sort"], .null)
        XCTAssertEqual(input["query"], "fix")
        XCTAssertEqual(input["filters"], [
            "labels": [["Docs"], ["needs, triage", "bug"], ["area:web", "area:ios"]],
            "excludedLabels": ["hold"], "author": "@me", "draft": "hide",
            "review": "changes-requested", "checks": "failing",
        ])
        filters.set(.checks, nil)
        XCTAssertTrue(filters.query.hasSuffix("review:changes_requested"))
        XCTAssertEqual(filters.request(.pullRequest, projectID: "p")["filters"]["checks"], .null)
        filters.query = #"fix  review:approved   "unfinished"#
        filters.set(.review, "none")
        XCTAssertEqual(filters.query, #"fix  "unfinished"#)
        XCTAssertEqual(filters.values[.review], "none")
    }

    func testIssueSearchStaysLiteralAndUsesTheTrackerLoginAndWireLengthLimit() {
        var filters = ReviewListFilters()
        let prefix = "label:bug " + String(repeating: "x", count: 189)
        filters.query = "  " + prefix + "😀"
        filters.assignee = "ava"
        filters.labels = ["urgent", "docs"]
        filters.sort = "created"
        let input = filters.request(.issue, projectID: "p", refresh: true)
        XCTAssertEqual(input, [
            "projectId": "p", "state": "open", "involvement": "all", "limit": 40,
            "query": .string(prefix), "assignee": "ava", "labels": ["docs", "urgent"],
            "sort": "created", "refresh": true,
        ])
        XCTAssertEqual(ReviewListQuery("author:ava author:kai status:pending is:open").payload, [:])
        XCTAssertEqual(ReviewListQuery("author:" + prefix.replacingOccurrences(of: " ", with: "-") + "😀").values[.author]?.utf16.count, 199)
    }

    func testLocalPullRequestSearchCarriesViewerAndFiltersAcrossPages() throws {
        var filters = ReviewListFilters()
        filters.query = "parser #2 author:me label:bug,fix -label:hold"
        filters.sort = "oldest"
        let row: JSON = [
            "projectId": "p", "host": "git", "repository": "org/repo", "number": 2,
            "state": "open", "title": "Update", "headBranch": "parser", "author": ["login": "AVA"],
            "labels": [["name": "Fix"]], "updatedAt": "2026-01-02T00:00:00Z",
        ]
        var hidden = row
        hidden["labels"] = [["name": "fix"], ["name": "hold"]]
        var list = ReviewList()
        list.receive(["entries": [hidden], "viewers": ["git": "ava"],
                      "providers": [["host": "git", "searchesOnHost": false]], "nextCursors": ["git": "next"]],
                     kind: .pullRequest, projectIDs: ["p"], filters: filters)
        XCTAssertTrue(list.items.isEmpty)
        let page = try XCTUnwrap(list.next)
        XCTAssertEqual(filters.request(.pullRequest, projectID: "p", next: page)["cursors"], ["git": "next"])
        var older = row
        older["number"] = 20
        older["updatedAt"] = "2026-01-01T00:00:00Z"
        var unmatched = row
        unmatched["number"] = 3
        list.receive(["entries": [row, older, unmatched], "truncated": true],
                     kind: .pullRequest, projectIDs: ["p"], filters: filters, page: page)
        XCTAssertEqual(list.items.map(\.key), ["#20", "#2"])
        let wider = filters.request(.pullRequest, projectID: "p", next: try XCTUnwrap(list.next))
        XCTAssertEqual(wider["limit"], 80)
        XCTAssertEqual(wider["cursors"], .null)
    }

    func testIssuePagesRespectHostSearchCreationOrderAndRetryCursors() throws {
        var filters = ReviewListFilters()
        filters.query = "APP"
        filters.sort = "created"
        let scope: JSON = ["projectId": "p", "host": "tracker", "tracker": "jira", "scope": "team"]
        var row = scope
        row["title"] = "Newer"
        row["key"] = "1"
        row["displayKey"] = "APP-1"
        row["createdAt"] = "2026-01-02T00:00:00Z"
        var list = ReviewList()
        list.receive(["entries": [row], "trackers": [["host": "tracker", "tracker": "jira", "configured": true,
                                                      "capabilities": ["search": false, "labels": true]]],
                      "nextCursors": ["team": "next"]], kind: .issue, projectIDs: ["p"], filters: filters)
        XCTAssertEqual(list.issueScopes(for: "labels"), [scope])
        XCTAssertTrue(list.issueScopes(for: "create").isEmpty)
        let page = try XCTUnwrap(list.next)
        list.receive(["errors": [["message": "Retry"]], "nextCursors": ["team": "next"]],
                     kind: .issue, projectIDs: ["p"], filters: filters, page: page)
        XCTAssertEqual(list.next, page)
        XCTAssertEqual(list.notice, "Retry")
        var older = row
        older["title"] = "Older"
        older["key"] = "2"
        older["createdAt"] = "2026-01-01T00:00:00Z"
        older["updatedAt"] = "2026-01-03T00:00:00Z"
        var unmatched = older
        unmatched["key"] = "3"
        unmatched["displayKey"] = "OTHER-3"
        list.receive(["entries": [older, unmatched]], kind: .issue, projectIDs: ["p"], filters: filters, page: page)
        XCTAssertEqual(list.items.map(\.title), ["Newer", "Older"])
        XCTAssertNil(list.next)
        XCTAssertNil(list.notice)
    }
}
