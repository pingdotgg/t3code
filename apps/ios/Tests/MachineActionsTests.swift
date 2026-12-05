import UIKit
import XCTest
@testable import T3Code

@MainActor
final class MachineActionsTests: XCTestCase {
    func testCombinedUndoReturnsToTheOriginatingMachineWithoutLoadingItsSidebar() async {
        let first = SidebarViewController(), second = SidebarViewController()
        let list = MachinesViewController()
        let thread = ThreadSummary(id: "same", projectId: "same", title: "Same", isPinned: true)
        var changes: [String: [SidebarTriage]] = [:]
        let hold = AsyncStream<Void>.makeStream()
        first.onTriage = { _, action in
            if action == .archive(true) {
                for await _ in hold.stream { break }
            }
            changes["a", default: []].append(action)
        }
        second.onTriage = { _, action in changes["b", default: []].append(action) }
        let undo = SidebarUndo(presenter: list) {}
        let slow = first.triage([thread], .archive(true), undo: undo)
        await second.triage([thread], .settle(true), undo: undo)?.value
        hold.continuation.finish()
        await slow?.value
        XCTAssertEqual(undo.title, SidebarTriage.settle(true).undoTitle)
        await undo.perform()?.value
        XCTAssertEqual(undo.title, SidebarTriage.archive(true).undoTitle)
        await undo.perform()?.value
        XCTAssertNil(undo.title)
        XCTAssertEqual(changes["a"], [.archive(true), .archive(false)])
        XCTAssertEqual(changes["b"], [.settle(true), .settle(false), .pin(true)])
        XCTAssertFalse(first.isViewLoaded)
        XCTAssertFalse(second.isViewLoaded)
    }

    func testReplacingAMachineInvalidatesQueuedChangesAndUndo() async {
        let owner = SidebarViewController(), replacement = SidebarViewController()
        let list = MachinesViewController()
        let undo = SidebarUndo(presenter: list) {}
        let thread = ThreadSummary(id: "same", projectId: "p", title: "Thread")
        var current = owner
        var changes: [SidebarTriage] = []
        owner.onTriage = { _, action in changes.append(action) }
        replacement.onTriage = { _, _ in XCTFail("A retained menu cannot target a new connection") }
        let allowed = { current === owner }
        await owner.triage([thread], .pin(true), undo: undo, allowed: allowed)?.value
        let pending = owner.triage([thread], .archive(true), undo: undo, allowed: allowed)
        current = replacement
        await pending?.value
        await undo.perform()?.value
        XCTAssertEqual(changes, [.pin(true)])
    }
}
