import UIKit
import XCTest
@testable import T3Code

@MainActor
final class TimelineHistoryTests: TimelineTestCase {
    private func message(_ n: Int) -> TimelineItem {
        TimelineItem(id: String(n), kind: .user, text: "Message \(n)", raw: ["ordinal": .number(Double(n))])
    }

    private func gap(_ n: Int, cursor: String = "before") -> HistoryGap {
        HistoryGap(seamItemID: String(n), cursor: cursor, ordinal: n, afterOrdinal: 1)
    }

    func testMissingHistorySeparatesStepsEvenWhenTheSeamIsHiddenOrGone() {
        let steps = [1, 8, 9].map { n in
            TimelineItem(id: String(n), kind: .tool, text: "Read", raw: ["ordinal": .number(Double(n))], runId: "a")
        }
        let items = steps + [message(10)]
        let pages = TimelinePages(items: items, gaps: [gap(7), gap(8), gap(11)])
        var open: Set<TimelineRow.ID> = []
        let rows = TimelineRow.build(items, earlier: false, open: &open, pages: pages)
        XCTAssertEqual(rows.map(\.id), [.item("1"), .gap("7"), .gap("8"), .group("8"), .item("10"), .gap("11")])
        let hidden = TimelineRow.build(items, earlier: false, open: &open, filter: TimelineFilter(.zen), pages: pages)
        XCTAssertEqual(hidden.map(\.id), [.gap("7"), .gap("8"), .item("10"), .gap("11")])
        XCTAssertNil(hidden.last?.body(in: items))
    }

    func testFillingMiddlePageKeepsSelectionAndReadingLine() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let timeline = TimelineViewController()
        window.rootViewController = timeline
        window.isHidden = false
        defer { window.isHidden = true }
        timeline.view.layoutIfNeeded()
        let all = (0..<100).map(message)
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        timeline.display(Array(all.prefix(2) + all.suffix(40)), gaps: [gap(60)])
        while let task = timeline.rendering { await task.value }
        timeline.scrollViewWillBeginDragging(list)
        list.contentOffset.y = -list.contentInset.top
        list.layoutIfNeeded()
        var requests: [TimelineRequest] = []
        timeline.onLoadEarlier = { requests.append($0) }
        let button = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 2, section: 0)) as? TimelineCell)
        button.activate?()
        XCTAssertEqual(requests, [.gap("60")])
        timeline.jumpToMessage("65")
        while let task = timeline.rendering { await task.value }
        let selected = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 8, section: 0)))
        let body = try XCTUnwrap(selected.contentView.subviews.compactMap { $0 as? UITextView }.first)
        body.selectedRange = NSRange(location: 0, length: 7)
        let y = selected.frame.minY - list.contentOffset.y
        timeline.display(all)
        while let task = timeline.rendering { await task.value }
        XCTAssertTrue(selected === list.cellForItem(at: IndexPath(item: 65, section: 0)))
        XCTAssertEqual(selected.frame.minY - list.contentOffset.y, y, accuracy: 1)
        XCTAssertEqual(body.selectedRange, NSRange(location: 0, length: 7))
    }

    func testFindCanContinueWhenOnlyTheMiddleCursorMoves() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 640)
        timeline.view.layoutIfNeeded()
        let session = timeline.findInThread()
        var requests: [TimelineRequest] = []
        timeline.onLoadEarlier = { requests.append($0) }
        timeline.display([message(1), message(100)], gaps: [gap(100)])
        session.seek("Message 20", messageID: "20")
        await session.searching?.value
        timeline.display([message(1), message(100)], gaps: [gap(100, cursor: "moved")])
        await session.searching?.value
        XCTAssertEqual(requests, [.entry("20"), .entry("20")])
        timeline.display([message(1), message(20), message(100)], gaps: [gap(100)])
        await session.searching?.value
        XCTAssertEqual(session.highlightedResultIndex, 0)
        XCTAssertNil(session.historyTarget)
    }

    func testReopeningChatRestoresTheSameFindOccurrenceWithoutMovingTheReader() async throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Test",
            baseURL: URL(string: "https://example.invalid")!, isCloud: false, permissions: [])
        let workspace = WorkspaceController(environment: environment)
        defer {
            workspace.stop()
            ReadingPositions.remove(environmentID: environment.id)
        }
        func openChat() -> ChatController {
            let chat = ChatController(workspace: workspace, project: Project(id: "p", title: "Test"),
                                      thread: ThreadSummary(id: "t", projectId: "p", title: "Retry limits"))
            chat.view.frame = CGRect(x: 0, y: 0, width: 390, height: 640)
            chat.view.layoutIfNeeded()
            return chat
        }
        let older = TimelineItem(id: "limits", kind: .assistant, text: "20, **20**, 20")
        let recent = (100..<150).map(message)
        let first = openChat()
        first.timeline.display([older] + recent)
        let find = first.timeline.findInThread("20", messageID: older.id)
        await find.searching?.value
        find.forward()
        XCTAssertEqual(find.highlightedResultIndex, 1)
        first.timeline.scrollToBottom(animated: false)
        workspace.saveReadingPosition(of: first)

        let reopened = openChat()
        let timeline = reopened.timeline
        let restored = try XCTUnwrap(timeline.view.subviews.compactMap { $0 as? TimelineFindSession }.first)
        XCTAssertEqual(restored.field.text, "20")
        var requests: [TimelineRequest] = []
        timeline.onLoadEarlier = { requests.append($0) }
        timeline.display(recent, hasEarlier: true)
        await restored.searching?.value
        XCTAssertEqual(requests, [.entry(older.id)])
        timeline.display([message(20), older] + recent)
        await restored.searching?.value
        while let task = timeline.rendering { await task.value }
        XCTAssertEqual(restored.highlightedResultIndex, 2)
        let list = timeline.scrollView
        XCTAssertEqual(list.contentOffset.y + list.bounds.height, list.contentSize.height + list.contentInset.bottom, accuracy: 1)

        restored.close()
        workspace.saveReadingPosition(of: reopened)
        XCTAssertFalse(openChat().timeline.view.subviews.contains { $0 is TimelineFindSession })
    }

    func testDeferredStepControlAndBookmarkUseTheWorkCursor() async throws {
        let first = TimelineItem(id: "tool", kind: .tool, text: "Read", raw: [
            "ordinal": 2, "deferredWork": ["cursor": "tools", "itemCount": 300, "lastOrdinal": 301]
        ], runId: "run")
        let saved = TimelineItem(id: "saved", kind: .reasoning, text: "Details", raw: ["ordinal": 50], runId: "run")
        let tail = (302..<330).map(message)
        let items = [first] + tail
        let pages = TimelinePages(items: items)
        var open: Set<TimelineRow.ID> = []
        XCTAssertEqual(TimelineRow.build(items, earlier: false, open: &open, pages: pages)[1].id, .work("tool"))
        XCTAssertEqual(TimelineRow.build(items, earlier: false, open: &open, filter: TimelineFilter(.zen), pages: pages).map(\.id),
                       tail.map { .item($0.id) })
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 640)
        timeline.view.layoutIfNeeded()
        timeline.display([saved] + tail)
        timeline.jumpToMessage(saved.id)
        let bookmark = try XCTUnwrap(timeline.bookmark)
        timeline.reset()
        timeline.restore(bookmark)
        var requests: [TimelineRequest] = []
        timeline.onLoadEarlier = { requests.append($0) }
        timeline.display(items)
        XCTAssertEqual(requests, [.work("tool")])
        timeline.display(items)
        XCTAssertEqual(requests.count, 1)
        timeline.display([first, saved] + tail)
        while let task = timeline.rendering { await task.value }
        XCTAssertNil(timeline.historyTarget)
    }

    func testLoadingStepsOpensTheGroupWithoutASecondTap() throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 390, height: 640)
        timeline.view.layoutIfNeeded()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let anchor = TimelineItem(id: "first", kind: .tool, text: "Read", raw: [
            "ordinal": 1, "deferredWork": ["cursor": "next", "itemCount": 3, "lastOrdinal": 3]
        ])
        timeline.display([anchor])
        timeline.onLoadEarlier = { [weak timeline] request in
            XCTAssertEqual(request, .work("first"))
            timeline?.display(["first", "second", "third"].map { TimelineItem(id: $0, kind: .tool, text: "Read") })
        }
        let control = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 1, section: 0)) as? TimelineCell)
        control.activate?()
        XCTAssertEqual(list.numberOfItems(inSection: 0), 4)
    }
}
