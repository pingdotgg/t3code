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
        let index = PaletteIndex(actions: [.newThread, .settings],
                                 shell: ShellSnapshot(projects: [project], threads: [current, other]),
                                 current: current.id, machines: [])
        XCTAssertEqual(index.results("METEO maps").map(\.target), [.thread("other"), .thread("current")])
        XCTAssertEqual(index.results("weather").map(\.target), [.project("p")])
        let results = index.addingMessages([current, body, body], to: index.results("radar"), query: "radar")
        XCTAssertEqual(results.map(\.target), [.thread("other"), .thread("current"), .message(body, "radar")])
        XCTAssertEqual(results.last?.detail, body.preview)
        XCTAssertEqual(index.results("  > ").map(\.target), [.action(.newThread), .action(.settings)])
    }

    func testDraftPickerIncludesProjectsAndSearchesOnlyWritableConversations() {
        let project = Project(id: "p", title: "Orbit", workspaceRoot: "/work/orbit")
        let active = ThreadSummary(id: "a", projectId: "p", title: "Review", branch: "main", updatedAt: Date())
        let archived = ThreadSummary(id: "b", projectId: "p", title: "Review", archivedAt: Date())
        let shell = ShellSnapshot(projects: [project], threads: [active, archived])
        let index = PaletteIndex(actions: [], shell: shell, current: nil, machines: [], choosingDraft: true)
        XCTAssertEqual(index.results("").map(\.target), [.project("p"), .thread("a")])
        XCTAssertEqual(index.results("Orbit main").map(\.target), [.thread("a")])
        var older = active
        older.id = "older"
        older.searchSnippet = "A matching message"
        let matches = index.addingMessages([archived, older], to: [], query: "matching")
        XCTAssertEqual(matches.map(\.target), [.message(older, "matching")])
    }

    func testReadOnlySearchExcludesProjectCreationAndKeepsMachineIDsDistinct() throws {
        let url = try XCTUnwrap(URL(string: "https://example.invalid"))
        let machines = ["A", "B"].map { SavedEnvironment(id: $0, name: "Office", baseURL: url, isCloud: false, permissions: []) }
        let shell = ShellSnapshot(projects: [Project(id: "project", title: "Office")])
        let index = PaletteIndex(actions: [], shell: shell, current: nil, machines: machines)
        XCTAssertEqual(index.results("office").map(\.target), [.machine("A"), .machine("B")])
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
