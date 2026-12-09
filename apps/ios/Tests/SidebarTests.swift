import XCTest
@testable import T3Code

final class SidebarTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    func testSnoozeStartsDurationsAtSelectionAndKeepsTheDisplayedCalendarDay() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: -7 * 3600))
        let sunday = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 8, day: 30, hour: 23, minute: 59, second: 20)))
        let menu = SidebarSnooze.options([
            ["kind": "at", "day": "monday", "time": "09:00"],
            ["kind": "after", "minutes": 90],
            ["kind": "at", "day": "tomorrow", "time": "01:29"],
        ], now: sunday, calendar: calendar)
        let monday = sunday.addingTimeInterval(60)
        XCTAssertEqual(menu.map { $0.wake(at: monday) }, [
            monday.addingTimeInterval(90 * 60),
            calendar.date(bySettingHour: 9, minute: 0, second: 0, of: monday),
            SidebarSnooze.indefinite,
        ])
    }

    func testHiddenTagPreferenceIsScopedAndRevealIsTemporary() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var settings: JSON = ["hideTaggedThreads": true, "hiddenThreadTags": [" private ", "", 2, "private"]]
        let hidden = SidebarTags.hiddenTags(settings: settings)
        XCTAssertEqual(hidden, ["private"])
        settings["hideTaggedThreads"] = false
        XCTAssertTrue(SidebarTags.hiddenTags(settings: settings).isEmpty)
        SidebarTags(environmentID: "a", hidden: hidden, revealed: true).save(defaults: defaults)
        XCTAssertTrue(SidebarTags.load(for: "a", defaults: defaults).isFiltering)
        XCTAssertNil(SidebarTags.load(for: "b", defaults: defaults).hidden)
        SidebarTags.remove(for: "a", defaults: defaults)
        XCTAssertNil(SidebarTags.load(for: "a", defaults: defaults).hidden)
    }

    func testChildrenFollowTheParentButForksUseTheirOwnTags() {
        func row(_ id: String, _ raw: JSON) -> ThreadSummary {
            ThreadSummary(id: id, projectId: "p", title: id, raw: raw)
        }
        let rows = [
            row("root", ["tags": ["private"]]),
            row("fork", ["tags": ["Private"], "lineage": ["relationshipToParent": "fork", "parentThreadId": "root"]]),
            row("child", ["lineage": ["relationshipToParent": "subagent", "parentThreadId": "root"]]),
            row("step", ["lineage": ["workflowStep": true, "parentThreadId": "child"]]),
            row("side", ["tags": ["private"], "lineage": ["sideChat": true, "parentThreadId": "fork"]]),
            row("task", ["delegatedFrom": ["environmentId": "a", "threadId": "step"]]),
            row("remote", ["delegatedFrom": ["environmentId": "b", "threadId": "fork"]]),
            row("orphan", ["lineage": ["sideChat": true, "parentThreadId": "missing"]]),
            row("cycle", ["lineage": ["sideChat": true, "parentThreadId": "cycle"]]),
        ]
        let tags = SidebarTags(environmentID: "a", hidden: ["private"])
        XCTAssertEqual(tags.hiddenIDs(in: rows, isCached: false), ["root", "child", "step", "task", "remote", "orphan"])
        let cache = [row("legacy", [:]), row("untagged", ["tags": []])]
        XCTAssertEqual(tags.hiddenIDs(in: cache, isCached: true), ["legacy"])
        XCTAssertTrue(tags.hiddenIDs(in: cache, isCached: false).isEmpty)
    }

    func testSearchAndArchiveRespectLiveTagsAndReveal() async {
        let shell = ShellSnapshot(threads: [
            ThreadSummary(id: "live", projectId: "p", title: "Live", raw: ["tags": ["private"]]),
            ThreadSummary(id: "archived", projectId: "p", title: "Archive", archivedAt: now, raw: ["tags": ["private"]]),
            ThreadSummary(id: "open", projectId: "p", title: "Open", raw: ["tags": ["Design"]]),
        ])
        let matches = [
            ThreadSummary(id: "live", projectId: "p", title: "Stale"),
            ThreadSummary(id: "remote", projectId: "p", title: "Hidden", raw: ["tags": ["private"]]),
        ]
        var tags = SidebarTags(environmentID: "a", hidden: ["private"])
        let visible = await SidebarList.build(shell: shell, filter: SidebarFilter(query: "#design"), matches: matches, now: now, tags: tags)
        XCTAssertEqual(visible.rows, [.thread("open")])
        XCTAssertTrue(visible.labels["open"]?.detail.contains("#Design") == true)
        let plain = await SidebarList.build(shell: shell, filter: SidebarFilter(query: "design", fields: []), matches: [], now: now, tags: tags)
        XCTAssertEqual(plain.labels["open"]?.detail, "")
        let archive = SidebarFilter(archived: true)
        let hidden = await SidebarList.build(shell: shell, filter: archive, matches: [], now: now, tags: tags)
        XCTAssertTrue(hidden.rows.isEmpty)
        tags.revealed = true
        let revealed = await SidebarList.build(shell: shell, filter: archive, matches: [], now: now, tags: tags)
        XCTAssertEqual(revealed.rows, [.thread("archived")])
    }

    func testOnlyMessageMatchesOpenFind() async {
        var title = ThreadSummary(id: "title", projectId: "p", title: "Needle")
        var body = ThreadSummary(id: "body", projectId: "p", title: "Thread")
        let shell = ShellSnapshot(threads: [title, body])
        title.searchSnippet = "Needle"
        body.searchSnippet = "Needle"
        body.searchMessageID = "message"
        let result = await SidebarList.build(shell: shell, filter: SidebarFilter(query: "needle"),
                                             matches: [title, body], now: now)
        XCTAssertEqual(result.messageQueries, ["body": "needle"])
        XCTAssertEqual(result.threads["body"]?.searchMessageID, "message")
    }

    func testSearchMergesOlderMatchesWithoutOverwritingLiveChanges() async {
        let project = Project(id: "p", title: "Café")
        let renamed = ThreadSummary(id: "a", projectId: "p", title: "Renamed")
        let archived = ThreadSummary(id: "b", projectId: "p", title: "Archived", archivedAt: now)
        let local = ThreadSummary(id: "c", projectId: "p", title: "Search")
        let shell = ShellSnapshot(projects: [project], threads: [renamed, archived, local], hasOlderSettled: true)
        let matches = [
            ThreadSummary(id: "a", projectId: "p", title: "Old", preview: "Matching message"),
            ThreadSummary(id: "b", projectId: "p", title: "Still active in old results"),
            ThreadSummary(id: "d", projectId: "p", title: "Older"),
            ThreadSummary(id: "e", projectId: "other", title: "Search"),
        ]
        let filter = SidebarFilter(query: "cafe search", projectID: "p", collapsed: [.active])
        let result = await SidebarList.build(shell: shell, filter: filter, matches: matches, now: now)
        XCTAssertEqual(result.rows, [.thread("a"), .thread("c"), .thread("d")])
        XCTAssertEqual(result.threads["a"]?.title, "Renamed")
        XCTAssertTrue(result.labels["a"]?.detail.contains("Matching message") == true)
    }

    func testRequestsStayVisibleAndWakeMovesSnoozedThreadsBack() async {
        let lineage: JSON = ["lineage": ["relationshipToParent": "subagent"]]
        let wake = now.addingTimeInterval(60)
        let shell = ShellSnapshot(threads: [
            ThreadSummary(id: "child", projectId: "p", title: "Child", raw: lineage),
            ThreadSummary(id: "ask", projectId: "p", title: "Approve", snoozedUntil: wake, needsAttention: true, raw: lineage),
            ThreadSummary(id: "later", projectId: "p", title: "Later", snoozedUntil: wake),
        ], hasOlderSettled: true)
        let filter = SidebarFilter(collapsed: [.snoozed])
        let before = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now)
        XCTAssertEqual(before.rows, [.group(.attention), .thread("ask"), .group(.snoozed), .group(.settled), .older(loading: false)])
        XCTAssertEqual(before.nextWake, wake)
        let after = await SidebarList.build(shell: shell, filter: filter, matches: [], now: wake)
        XCTAssertEqual(after.rows, [.group(.attention), .thread("ask"), .group(.active), .thread("later"), .group(.settled), .older(loading: false)])
        XCTAssertNil(after.nextWake)
    }

    func testSnoozedQuestionOnlyWakesForANewerRequest() async {
        func question(_ id: String, askedAt: Int) -> ThreadSummary {
            ThreadSummary(id: id, projectId: "p", title: id, snoozedUntil: now.addingTimeInterval(120),
                          needsAttention: true, raw: [
                            "snoozedAt": 2000,
                            "pendingRuntimeRequest": ["kind": "user_input", "createdAt": .number(Double(askedAt))]
                          ])
        }
        let shell = ShellSnapshot(threads: [question("old", askedAt: 1000), question("new", askedAt: 3000)])
        let result = await SidebarList.build(shell: shell, filter: SidebarFilter(), matches: [], now: now)
        XCTAssertEqual(result.rows, [.group(.attention), .thread("new"), .group(.snoozed), .thread("old")])
    }

    func testPreferencesStayInTheirEnvironmentAndNeverRestoreSearchOrArchive() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var settings = SidebarFilter(query: "private search", archived: true, projectID: "p", projectMatch: .repositoryPath,
                                     grouping: .project, workingSection: false, order: .title, scope: .unread,
                                     fields: [.model, .links], wrapTitle: false, collapsed: [.project("p")])
        settings.save(for: "one", defaults: defaults)
        settings.query = ""
        settings.archived = false
        XCTAssertEqual(SidebarFilter.load(for: "one", defaults: defaults), settings)
        XCTAssertEqual(SidebarFilter.load(for: "two", defaults: defaults), SidebarFilter(grouping: .project))
        settings.projectID = nil
        XCTAssertNil(settings.projectMatch)
    }

    func testWorkingSectionCanBeMergedWithoutLosingStatusOrPinnedPlacement() async {
        let shell = ShellSnapshot(threads: [
            ThreadSummary(id: "busy", projectId: "p", title: "Busy", isRunning: true),
            ThreadSummary(id: "idle", projectId: "p", title: "Idle"),
            ThreadSummary(id: "pin", projectId: "p", title: "Pinned", isRunning: true, isPinned: true),
        ])
        var filter = SidebarFilter(order: .title, collapsed: [.working])
        let separate = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now)
        XCTAssertEqual(separate.rows, [.group(.pinned), .thread("pin"), .group(.active), .thread("idle"), .group(.working)])
        filter.workingSection = false
        let merged = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now)
        XCTAssertEqual(merged.rows, [.group(.pinned), .thread("pin"), .group(.active), .thread("busy"), .thread("idle")])
        XCTAssertEqual(merged.labels["busy"]?.state, .working)
    }

    func testProjectHeadingsSurviveWorkingAndEmptyProjectsButFollowFilters() async {
        let projects = [Project(id: "a", title: "App"), Project(id: "b", title: "Empty", raw: ["pinnedAt": 1]),
                        Project(id: "c", title: "Old", raw: ["archivedAt": 1]),
                        Project(id: "s", title: "Scratch", raw: ["isScratch": true])]
        let shell = ShellSnapshot(projects: projects, threads: [
            ThreadSummary(id: "busy", projectId: "a", title: "Busy", isRunning: true),
            ThreadSummary(id: "private", projectId: "b", title: "Hidden", raw: ["tags": ["quiet"]])
        ])
        let tags = SidebarTags(environmentID: "host", hidden: ["quiet"])
        var filter = SidebarFilter(grouping: .project)
        let list = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now, tags: tags)
        XCTAssertEqual(list.rows, [.group(.working), .thread("busy"), .group(.project("b")), .group(.project("a"))])
        filter.scope = .working
        let working = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now, tags: tags)
        XCTAssertEqual(working.rows, [.group(.working), .thread("busy")])
        filter.scope = .all
        filter.projectID = "b"
        let selected = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now, tags: tags)
        XCTAssertEqual(selected.rows, [.group(.project("b"))])
    }

    func testKeyboardOrderUsesVisibleFilteredRowsAndIgnoresHeadersAndPaging() async {
        let projects = [Project(id: "a", title: "Alpha"), Project(id: "z", title: "Zulu", raw: ["pinnedAt": 1000])]
        let shell = ShellSnapshot(projects: projects, threads: [
            ThreadSummary(id: "ten", projectId: "a", title: "Task 10", isUnread: true),
            ThreadSummary(id: "read", projectId: "a", title: "Task 1"),
            ThreadSummary(id: "two", projectId: "a", title: "Task 2", isUnread: true),
            ThreadSummary(id: "hidden", projectId: "z", title: "Hidden", isUnread: true),
        ], hasOlderSettled: true)
        let filter = SidebarFilter(grouping: .project, order: .title, scope: .unread, collapsed: [.project("z")])
        let list = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now)
        XCTAssertEqual(list.rows, [.group(.project("z")), .group(.project("a")), .thread("two"), .thread("ten"), .older(loading: false)])
        XCTAssertEqual(list.thread(at: 0)?.id, "two")
        XCTAssertEqual(list.thread(at: 1)?.id, "ten")
        XCTAssertNil(list.thread(at: 2))
    }

    func testRowCustomizationHidesMetadataWithoutChangingCreationOrder() async {
        let shell = ShellSnapshot(threads: [
            ThreadSummary(id: "older", projectId: "p", title: "Older", updatedAt: now, raw: ["createdAt": 1000]),
            ThreadSummary(id: "newer", projectId: "p", title: "Newer", modelSelection: ["model": "model"],
                          raw: ["createdAt": 2000, "linkedPullRequest": ["number": 42]]),
        ])
        let filter = SidebarFilter(grouping: .none, order: .created, fields: [.model, .links], wrapTitle: false)
        let list = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now)
        XCTAssertEqual(list.rows, [.thread("newer"), .thread("older")])
        XCTAssertEqual(list.labels["newer"]?.detail, "model · #42")
        XCTAssertEqual(list.labels["newer"]?.wrapTitle, false)
        XCTAssertNil(list.labels["newer"]?.date)
    }

    func testRepositoryGroupingUsesOriginAndKeepsSeparateProjectsSelectable() async {
        let projects = [
            Project(id: "a", title: "Main", raw: ["repositoryIdentity": ["canonicalKey": "upstream"]]),
            Project(id: "b", title: "Checkout", raw: ["repositoryIdentity": [
                "canonicalKey": "fork", "origin": ["canonicalKey": "upstream"]
            ]]),
        ]
        let shell = ShellSnapshot(projects: projects, threads: [
            ThreadSummary(id: "one", projectId: "a", title: "One"),
            ThreadSummary(id: "two", projectId: "b", title: "Two"),
        ])
        let list = await SidebarList.build(shell: shell, filter: SidebarFilter(grouping: .repository), matches: [], now: now)
        XCTAssertEqual(list.rows, [.group(.repository("upstream")), .thread("one"), .thread("two")])
        XCTAssertEqual(list.thread(at: 1)?.projectId, "b")
        XCTAssertEqual(list.labels["two"]?.detail, "Checkout")
    }

    func testProjectFilterCanIncludeOtherCheckoutsOrJustTheSameRepositoryPath() async {
        let projects = [
            Project(id: "a", title: "Web", workspaceRoot: "/main/apps/web", raw: [
                "repositoryIdentity": ["canonicalKey": "upstream", "rootPath": "/main/"]
            ]),
            Project(id: "b", title: "Fork", workspaceRoot: #"D:\fork\apps\web"#, raw: [
                "repositoryIdentity": ["canonicalKey": "fork", "origin": ["canonicalKey": "upstream"], "rootPath": #"D:\fork"#]
            ]),
            Project(id: "c", title: "Server", workspaceRoot: "/main/apps/server", raw: [
                "repositoryIdentity": ["canonicalKey": "upstream", "rootPath": "/main"]
            ]),
            Project(id: "d", title: "Other", raw: ["repositoryIdentity": ["canonicalKey": "other"]]),
        ]
        let rows = projects.map { ThreadSummary(id: $0.id, projectId: $0.id, title: "Task") }
        let shell = ShellSnapshot(projects: projects, threads: rows)
        var filter = SidebarFilter(projectID: "a", projectMatch: .repository, grouping: .repositoryPath)
        let grouped = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now)
        XCTAssertEqual(grouped.counts, [.repository("upstream::apps/web"): 2, .repository("upstream::apps/server"): 1])
        filter.projectMatch = .repositoryPath
        filter.query = "task"
        let search = await SidebarList.build(shell: ShellSnapshot(projects: projects, threads: [rows[0]]),
                                             filter: filter, matches: rows, now: now)
        XCTAssertEqual(search.rows, [.thread("a"), .thread("b")])
        let cached = projects.map { Project(id: $0.id, title: $0.title) }
        XCTAssertEqual(filter.projectIDs(in: cached), ["a"])
        filter.projectMatch = nil
        let exact = await SidebarList.build(shell: shell, filter: filter, matches: [], now: now)
        XCTAssertEqual(exact.rows, [.thread("a")])
    }

    func testBulkUndoSkipsUnchangedRowsAndRestoresPinBeforeSnooze() {
        let wake = now.addingTimeInterval(120)
        var thread = ThreadSummary(id: "a", projectId: "p", title: "Thread", snoozedUntil: wake, isPinned: true)
        XCTAssertEqual(SidebarTriage.settle(true).inverse(for: thread, now: now), [.settle(false), .pin(true), .snooze(wake)])
        XCTAssertEqual(SidebarTriage.settle(true).inverse(for: thread, now: wake), [.settle(false), .pin(true)])
        XCTAssertEqual(SidebarTriage.pin(true).inverse(for: thread, now: now), [])
        thread.isSettled = true
        XCTAssertEqual(SidebarTriage.settle(true).inverse(for: thread, now: now), [])
    }
}
