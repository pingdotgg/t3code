import XCTest
@testable import T3Code

final class SidebarOrderTests: XCTestCase {
    private func row(_ id: String, _ raw: JSON, pinned: Bool = false) -> ThreadSummary {
        ThreadSummary(id: id, projectId: "p", title: id, updatedAt: Date(timeIntervalSince1970: 2_000_000_000),
                      isPinned: pinned, raw: raw)
    }

    func testActivityAndPositionFollowWireChangesIndependently() throws {
        var thread = try XCTUnwrap(ThreadSummary(wire: [
            "id": "a", "projectId": "p", "createdAt": 1000, "latestUserMessageAt": 2000
        ]))
        let key = thread.activeKey
        thread.raw["latestRunCompletedAt"] = 3000
        XCTAssertEqual(thread.dates.activityAt, Date(timeIntervalSince1970: 3))
        XCTAssertEqual(thread.activeKey, key)
        thread.raw["unsettledAt"] = 4000
        XCTAssertNotEqual(thread.activeKey, key)
        XCTAssertEqual(thread.dates.activityAt, Date(timeIntervalSince1970: 3))
    }

    func testUndoDoesNotMoveThreadsOrChangeTheirActivityTime() async {
        let shell = ShellSnapshot(threads: [
            row("first", ["createdAt": "2026-03-01T10:00:00.000Z", "unsettledAt": "2026-03-09T12:00:00.000Z"]),
            row("middle", ["createdAt": "2026-03-01T10:00:00.000Z", "activeOrderKey": "0zrngki"]),
            row("last", ["createdAt": "2026-03-09T10:00:00.000Z", "latestUserMessageAt": 120000,
                         "latestRunCompletedAt": 240000, "latestRunStartedAt": 180000]),
            row("saved", ["createdAt": "2026-03-10T10:00:00.000Z", "activeOrderKey": "m"]),
        ])
        let result = await SidebarList.build(shell: shell, filter: SidebarFilter(), matches: [], now: Date())
        XCTAssertEqual(result.rows, [.thread("first"), .thread("middle"), .thread("last"), .thread("saved")])
        XCTAssertEqual(result.labels["first"]?.date, shell.threads[0].raw["createdAt"].workspaceDate)
        XCTAssertEqual(result.labels["last"]?.date, Date(timeIntervalSince1970: 240))
    }

    func testMoveBetweenImpliedKeysWritesOnlyTheMovedThread() {
        let rows = [
            row("new", ["createdAt": "2026-03-09T12:00:00.000Z"]),
            row("old", ["createdAt": "2026-03-09T10:00:00.000Z"]),
            row("moved", ["activeOrderKey": "m"]),
        ]
        let original = SidebarOrder(pinned: false, ids: rows.map(\.id), all: rows)
        XCTAssertEqual(original.keys["new"], "0zrngkahzvbn")
        XCTAssertEqual(original.keys["old"], "0zrngkqbqsdn")
        var order = original
        order.move(from: 2, to: 1)
        XCTAssertEqual(order.ids, ["new", "moved", "old"])
        XCTAssertEqual(order.changes(from: original).map(\.key), ["0zrngki"])
        order.move(from: 1, to: 2)
        XCTAssertTrue(order.changes(from: original).isEmpty)
    }

    func testPinsUseManualOrderThenCreationDateAndReserveHiddenKeys() async {
        let rows = [
            row("c", ["createdAt": 2000], pinned: true),
            row("d", ["createdAt": 1000], pinned: true),
            row("b", ["pinOrderKey": "n"], pinned: true),
            row("a", ["pinOrderKey": "m"], pinned: true),
        ]
        let result = await SidebarList.build(shell: ShellSnapshot(threads: rows), filter: SidebarFilter(), matches: [], now: Date())
        XCTAssertEqual(result.arrangeable[.pinned], ["a", "b", "c", "d"])
        let hidden = row("hidden", ["pinOrderKey": "mn"], pinned: true)
        XCTAssertEqual(SidebarOrder.topPinKey(in: rows + [row("inactive", ["pinOrderKey": "b"])]), "g")
        let original = SidebarOrder(pinned: true, ids: ["a", "b", "c", "d"], all: rows + [hidden])
        var order = original
        order.move(from: 3, to: 1)
        XCTAssertEqual(order.changes(from: original).map(\.id), ["d"])
        XCTAssertNotEqual(order.keys["d"], "mn")
        order.move(from: 0, to: 3)
        let keys = order.ids.compactMap { order.keys[$0] }
        XCTAssertEqual(keys.count, 4)
        XCTAssertEqual(keys, keys.sorted())
        XCTAssertFalse(keys.contains("mn"))
    }

    func testMidpointsMatchTheSharedClientAcrossTiersAndAdjacentDigits() {
        XCTAssertEqual(SidebarOrder.between(nil, "b"), "an")
        XCTAssertEqual(SidebarOrder.between("m", "mb"), "man")
        XCTAssertEqual(SidebarOrder.between("0zrngkahzvbn", "m"), "0zw")
        XCTAssertEqual(SidebarOrder.between("0b", "0c"), "0bn")
        XCTAssertEqual(SidebarOrder.between("z", nil), "zn")
        XCTAssertNil(SidebarOrder.between("m", "m"))
        XCTAssertNil(SidebarOrder.between(nil, "ma"))
    }
}
