import UIKit
import XCTest
@testable import T3Code

final class CommandPaletteTests: XCTestCase {
    func testSearchMatchesProjectAndBranchAndKeepsMessageResultsStable() {
        let project = Project(id: "p", title: "Météo", workspaceRoot: "/projects/weather")
        let current = ThreadSummary(id: "current", projectId: "p", title: "Radar", branch: "maps")
        let other = ThreadSummary(id: "other", projectId: "p", title: "Radar detail", branch: "maps")
        var body = ThreadSummary(id: "body", projectId: "p", title: "Forecast", preview: "Radar map")
        body.searchSnippet = body.preview
        let shell = ShellSnapshot(projects: [project], threads: [current, other])
        let index = PaletteIndex(actions: [.newThread, .settings], machines: [], sources: [
            .init(shell: shell, tags: SidebarTags(environmentID: "A"), canCreate: true, current: current.id)
        ])
        XCTAssertEqual(index.results("METEO maps").map(\.target), [.thread("other"), .thread("current")])
        XCTAssertEqual(index.results("weather").map(\.target), [.project("p")])
        let local = index.results("radar")
        let results = local + index.messageRows([current, body, body], hostID: "A", query: "radar", local: local)
        XCTAssertEqual(results.map(\.target), [.thread("other"), .thread("current"), .message(body, "radar")])
        XCTAssertEqual(results.last?.detail, body.preview)
        XCTAssertEqual(index.results("  > ").map(\.target), [.action(.newThread), .action(.settings)])
    }

    func testDraftPickerIncludesProjectsAndSearchesOnlyWritableConversations() {
        let project = Project(id: "p", title: "Orbit", workspaceRoot: "/work/orbit")
        let active = ThreadSummary(id: "a", projectId: "p", title: "Review", branch: "main", updatedAt: Date())
        let archived = ThreadSummary(id: "b", projectId: "p", title: "Review", archivedAt: Date())
        let shell = ShellSnapshot(projects: [project], threads: [active, archived])
        let index = PaletteIndex(actions: [], machines: [], sources: [
            .init(shell: shell, tags: SidebarTags(environmentID: "A"), canCreate: true)
        ], choosingDraft: true)
        XCTAssertEqual(index.results("").map(\.target), [.project("p"), .thread("a")])
        XCTAssertEqual(index.results("Orbit main").map(\.target), [.thread("a")])
        var older = active
        older.id = "older"
        older.searchSnippet = "A matching message"
        let matches = index.messageRows([archived, older], hostID: "A", query: "matching", local: [])
        XCTAssertEqual(matches.map(\.target), [.message(older, "matching")])
    }

    func testReadOnlySearchExcludesProjectCreationAndKeepsMachineIDsDistinct() throws {
        let url = try XCTUnwrap(URL(string: "https://example.invalid"))
        let machines = ["A", "B"].map { SavedEnvironment(id: $0, name: "Office", baseURL: url, isCloud: false, permissions: []) }
        let shell = ShellSnapshot(projects: [Project(id: "project", title: "Office")])
        let index = PaletteIndex(actions: [], machines: machines, sources: [
            .init(shell: shell, tags: SidebarTags(environmentID: "A"), canCreate: false)
        ])
        XCTAssertEqual(index.results("office").map(\.target), [.machine("A"), .machine("B")])
    }

    @MainActor
    func testOfflineCommandsKeepProjectsAndVisibleRepliesAfterMessageEviction() {
        let id = UUID().uuidString
        let host = SavedEnvironment(id: id, name: "Desk", baseURL: URL(string: "https://example.invalid")!,
                                    isCloud: true, permissions: ["orchestration:read", "orchestration:operate"])
        for thread in ["visible", "hidden"] {
            ComposerDrafts.save(.init(text: "Unsent reply"), for: id + "/thread/" + thread)
        }
        let draftID = id + "/checkout/2/p"
        ComposerDrafts.save(.init(text: "Check the forecast"), for: draftID)
        ComposerDrafts.save(.init(text: "Recover notes"), for: id + "/new/removed")
        let workspace = WorkspaceController(environment: host)
        defer { workspace.stop(); ComposerDrafts.remove(environmentID: id); SidebarTags.remove(for: id) }
        let sidebar = workspace.sidebar
        sidebar.scratchWorkspaceRoot = "/scratch"
        sidebar.display(.init(projects: [Project(id: "p", title: "Orbit"),
                                         Project(id: "s", title: "Scratch", workspaceRoot: "/scratch")],
                              threads: [ThreadSummary(id: "visible", projectId: "p", title: "Map", raw: ["tags": []]),
                                        ThreadSummary(id: "hidden", projectId: "p", title: "Map", raw: ["tags": ["private"]]),
                                        ThreadSummary(id: "evicted", projectId: "p", title: "Map", raw: ["tags": []])],
                              isCached: true))
        func index() -> PaletteIndex {
            PaletteIndex(actions: workspace.availableActions, machines: [], sources: [.workspace(workspace)])
        }
        XCTAssertTrue(index().results("Map").isEmpty)
        XCTAssertEqual(index().results("Recover notes").map(\.target), [.draft(id + "/new/removed")])
        sidebar.hiddenTags = ["private"]
        let palette = index()
        XCTAssertTrue(workspace.availableActions.contains(.newThread))
        XCTAssertFalse(workspace.availableActions.contains(.newProject))
        XCTAssertEqual(palette.results("Orbit forecast").map(\.target), [.draft(draftID)])
        XCTAssertEqual(palette.results("Orbit").map(\.target), [.project("p"), .draft(draftID), .thread("visible")])
        XCTAssertEqual(palette.results("Unsent").map(\.target), [.thread("visible")])
        XCTAssertTrue(palette.results("Scratch").isEmpty)
    }

    func testSameIDsOnTwoMachinesKeepTheirOwnProjectsTagsAndMessageTargets() {
        let project = Project(id: "p", title: "Weather")
        let radar = ThreadSummary(id: "t", projectId: "p", title: "Radar", raw: ["tags": ["private"]])
        let hidden = ThreadSummary(id: "hidden", projectId: "p", title: "Hidden", raw: ["tags": ["private"]])
        let shell = ShellSnapshot(projects: [project], threads: [radar])
        let laptop = ShellSnapshot(projects: [project], threads: [hidden])
        let index = PaletteIndex(actions: [.settings], machines: [], sources: [
            .init(name: "Desk", shell: shell, tags: SidebarTags(environmentID: "A", hidden: []), canCreate: true),
            .init(name: "Laptop", shell: laptop, tags: SidebarTags(environmentID: "B", hidden: ["private"]), canCreate: true)
        ])
        XCTAssertEqual(index.results("Weather").filter { $0.target == .project("p") }.map(\.hostID), ["A", "B"])
        let local = index.results("Radar")
        XCTAssertEqual(local.map(\.hostID), ["A"])
        XCTAssertEqual(index.results("Desk radar").first?.target, .thread("t"))
        XCTAssertTrue(index.results("Laptop radar").isEmpty)

        var match = radar
        match.searchSnippet = "Radar on the coast"
        match.searchMessageID = "m"
        match.raw = [:]
        // An older search result must not undo the newer hidden tag in B's shell.
        var stale = match
        stale.id = hidden.id
        let hits = index.messageRows([stale, match, match], hostID: "B", query: "Radar", local: local)
        XCTAssertEqual(hits.map(\.target), [.message(match, "Radar")])
        XCTAssertEqual(hits.map(\.hostID), ["B"])
        XCTAssertEqual(hits.first?.detail, "Laptop · Radar on the coast")
    }

    @MainActor
    func testFastMachineShowsItsMatchBeforeCancellationDropsTheSlowReply() async {
        let gate = AsyncStream<Void>.makeStream()
        let slow = expectation(description: "The first machine starts its search")
        let fast = expectation(description: "The second machine returns while the first is pending")
        let hit = ThreadSummary(id: "t", projectId: "p", title: "Weather", searchMessageID: "m")
        let index = PaletteIndex(actions: [], machines: [], sources: [
            .init(shell: .init(), tags: SidebarTags(environmentID: "A"), canCreate: false, search: { _ in
                slow.fulfill()
                for await _ in gate.stream {}
                return [hit]
            }),
            .init(shell: .init(), tags: SidebarTags(environmentID: "B"), canCreate: false, search: { _ in [hit] }),
            .init(shell: .init(), tags: SidebarTags(environmentID: "C"), canCreate: false, search: { _ in
                throw URLError(.notConnectedToInternet)
            })
        ])
        var rows: [PaletteIndex.Row] = []
        let search = Task {
            await index.searchMessages("rain", local: []) { matches in
                rows += matches
                if matches.first?.hostID == "B" { fast.fulfill() }
            }
        }
        await fulfillment(of: [slow, fast], timeout: 2)
        search.cancel()
        gate.continuation.finish()
        _ = await search.value
        XCTAssertEqual(rows.map(\.hostID), ["B"])
        XCTAssertEqual(rows.map(\.target), [.message(hit, "rain")])
    }

    @MainActor
    func testRecentShortcutNeedsBothHostAndThread() {
        let item = UIApplicationShortcutItem(type: "thread.test", localizedTitle: "Recent", localizedSubtitle: nil,
                                            icon: nil, userInfo: ["host": "A" as NSString, "thread": "t/1" as NSString])
        XCTAssertEqual(HomeShortcuts.target(item)?.host, "A")
        XCTAssertEqual(HomeShortcuts.target(item)?.thread, "t/1")
        let missing = UIApplicationShortcutItem(type: "thread.test", localizedTitle: "Recent", localizedSubtitle: nil,
                                               icon: nil, userInfo: ["thread": "t/1" as NSString])
        XCTAssertNil(HomeShortcuts.target(missing))
    }
}
