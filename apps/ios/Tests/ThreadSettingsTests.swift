import XCTest
@testable import T3Code

final class ThreadSettingsTests: XCTestCase {
    private func thread(_ raw: JSON = [:], running: Bool = false, archived: Bool = false) -> ThreadPreferences {
        ThreadPreferences(ThreadSummary(id: "thread", projectId: "project", title: "",
                                        archivedAt: archived ? Date() : nil, isRunning: running, raw: raw))
    }

    func testTagValidationMatchesHostTrimControlAndUTF16Rules() {
        XCTAssertEqual(ThreadPreferences.tag("\u{FEFF} tag\n"), "tag")
        XCTAssertEqual(ThreadPreferences.tag("\u{200B}tag"), "\u{200B}tag")
        XCTAssertNil(ThreadPreferences.tag("\u{85}tag"))
        XCTAssertNil(ThreadPreferences.tag("one\ntwo"))
        XCTAssertNil(ThreadPreferences.tag(" \t "))
        let limit = String(repeating: "😀", count: 32)
        XCTAssertEqual(ThreadPreferences.tag(limit), limit)
        XCTAssertNil(ThreadPreferences.tag(limit + "a"))
    }

    func testTagsKeepCaseAndExactUnicodeSpellingAcrossLiveUpdates() throws {
        let original = thread(["tags": ["Café"]])
        XCTAssertNil(original.command(.tag(" Café ", true)))
        XCTAssertNotNil(original.command(.tag("café", true)))
        let change = ThreadPreferences.Change.tag(" Cafe\u{301} ", true)
        let command = try XCTUnwrap(original.command(change))
        XCTAssertEqual(command["type"], "thread.tag.set")
        XCTAssertEqual(command["threadId"], "thread")
        XCTAssertEqual(command["tagged"], true)
        XCTAssertEqual(command["tag"].string.map { Array($0.utf8) }, Array("Cafe\u{301}".utf8))
        XCTAssertFalse(original.reflects(change))
        let renamed = thread(["tags": ["Cafe\u{301}"]])
        XCTAssertNotEqual(renamed, original)
        XCTAssertTrue(renamed.reflects(change))
        XCTAssertEqual(renamed.command(.tag("Cafe\u{301}", false))?["tagged"], false)
    }

    func testToolChangesPreserveOtherSwitchesAndUseLatestLiveState() throws {
        let skill = ThreadTool(kind: .skills, name: "Review", inherited: true, detail: nil)
        let original = thread(["toolOverrides": ["skills": ["review": false], "mcpServers": ["docs": true]]])
        XCTAssertEqual(skill.choice(in: original.overrides), false)
        let change = ThreadPreferences.Change.tool(skill, true)
        let command = try XCTUnwrap(original.command(change))
        XCTAssertEqual(command["type"], "thread.tool-overrides.set")
        XCTAssertEqual(command["expectedToolOverrides"], original.overrides)
        XCTAssertEqual(command["toolOverrides"], ["skills": ["Review": true], "mcpServers": ["docs": true]])
        XCTAssertFalse(original.reflects(change))

        let live = thread(["toolOverrides": ["skills": ["review": true], "mcpServers": ["docs": false]]])
        XCTAssertTrue(live.reflects(change))
        XCTAssertEqual(live.command(.tool(skill, nil))?["toolOverrides"], ["mcpServers": ["docs": false]])
        XCTAssertEqual(live.command(.resetTools)?["toolOverrides"], [:])
        XCTAssertNil(thread().command(.resetTools))
    }

    func testUnavailableToolsCanOnlyReturnToDefaults() throws {
        let result: JSON = ["skills": [["name": "Review", "settingsEnabled": false]]]
        let current = thread(["toolOverrides": ["skills": ["review": true, "gone": false]]])
        let tools = ThreadTool.list(result, overrides: current.overrides, kind: .skills)
        XCTAssertEqual(tools.map(\.name), ["Review", "gone"])
        XCTAssertEqual(tools.first?.inherited, false)
        let missing = try XCTUnwrap(tools.last)
        XCTAssertNil(missing.inherited)
        XCTAssertNil(current.command(.tool(missing, true)))
        XCTAssertEqual(current.command(.tool(missing, nil))?["toolOverrides"], ["skills": ["review": true]])
    }

    func testArchivedRunningAndMovedThreadsRespectHostRestrictions() {
        let optedOut: JSON = ["autoSettleDisabledAt": "2026-01-01T00:00:00Z", "toolOverrides": ["skills": ["review": true]]]
        let running = thread(optedOut, running: true)
        XCTAssertNil(running.command(.resetTools))
        XCTAssertEqual(running.command(.autoSettle(true))?["type"], "thread.auto-settle.set")
        XCTAssertEqual(running.command(.autoSettle(true))?["enabled"], true)
        XCTAssertNil(thread(optedOut, archived: true).command(.autoSettle(true)))
        XCTAssertNil(thread(["handoff": ["state": "departed"]]).command(.tag("new", true)))
    }

    func testReceiptBeforeSnapshotAcceptsAnAlreadyReversedChange() throws {
        let original = thread()
        let change = ThreadPreferences.Change.tag("later", true)
        var pending = ThreadPreferences.Pending(change: change, command: try XCTUnwrap(original.command(change)))
        XCTAssertThrowsError(try pending.acknowledge(["sequence": -1]))
        try pending.acknowledge(["sequence": 12])
        pending.observedSequence = 11
        XCTAssertFalse(pending.finished(in: original))
        pending.observedSequence = 13
        XCTAssertTrue(pending.finished(in: original))
    }

    func testSnapshotBeforeReceiptWaitsForAcknowledgementAndAllowsInvisibleSessionDetach() throws {
        let original = thread(["toolOverrides": ["skills": ["review": false]]])
        var pending = ThreadPreferences.Pending(change: .resetTools, command: try XCTUnwrap(original.command(.resetTools)))
        pending.observedSequence = 12
        XCTAssertFalse(pending.finished(in: thread()))
        try pending.acknowledge(["sequence": 13])
        XCTAssertTrue(pending.finished(in: thread()))
    }
}
