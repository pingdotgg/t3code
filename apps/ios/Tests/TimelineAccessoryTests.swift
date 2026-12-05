import UIKit
import XCTest
@testable import T3Code

@MainActor
final class TimelineAccessoryTests: XCTestCase {
    private func checkCopyButtons(_ list: UICollectionView) throws -> UITextView {
        list.layoutIfNeeded()
        let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 0, section: 0)))
        cell.layoutIfNeeded()
        let body = try XCTUnwrap(cell.contentView.subviews.compactMap { $0 as? UITextView }.first)
        let buttons = cell.contentView.subviews.compactMap { $0 as? UIButton }.filter {
            $0.accessibilityLabel == String(localized: "Copy code")
        }
        XCTAssertLessThan(buttons.count, 20)
        var visible = 0
        for accessory in MarkdownAccessory.collect(in: body.textStorage) {
            let glyph = body.layoutManager.glyphIndexForCharacter(at: accessory.index)
            let line = body.layoutManager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            let center = CGPoint(x: body.bounds.maxX - 22, y: line.midY)
            guard list.bounds.contains(body.convert(center, to: list)) else { continue }
            visible += 1
            let target = cell.hitTest(body.convert(center, to: cell), with: nil)
            XCTAssertTrue(buttons.contains { $0 === target })
        }
        XCTAssertGreaterThan(visible, 0)
        return body
    }

    func testCopyButtonsFollowScrollJumpReflowAndStreamingWithoutClearingSelection() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 370, height: 420)
        timeline.view.layoutIfNeeded()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let id = UUID().uuidString
        let block = "A line that wraps differently after the phone unfolds.\n\n~~~swift\nlet value = 1\n~~~\n\n"
        let reply = String(repeating: block, count: 80)
        timeline.display([TimelineItem(id: id, kind: .assistant, text: reply, isStreaming: true)])
        while let task = timeline.rendering { await task.value }
        let body = try checkCopyButtons(list)
        let selection = NSRange(location: body.textStorage.length - 8, length: 4)
        body.selectedRange = selection
        list.contentOffset.y = list.contentSize.height / 2
        _ = try checkCopyButtons(list)
        XCTAssertEqual(body.selectedRange, selection)
        timeline.view.frame.size.width = 710
        timeline.view.layoutIfNeeded()
        while let task = timeline.rendering { await task.value }
        _ = try checkCopyButtons(list)
        timeline.jumpToMessage(id)
        _ = try checkCopyButtons(list)
        timeline.scrollToBottom(animated: false)
        let longer = reply + String(repeating: block, count: 12)
        timeline.display([TimelineItem(id: id, kind: .assistant, text: longer, isStreaming: true)])
        while let task = timeline.rendering { await task.value }
        _ = try checkCopyButtons(list)
    }

    func testMessageMenuLeavesCodeControlsToTheirOwnInteractions() async throws {
        let timeline = TimelineViewController()
        timeline.view.frame = CGRect(x: 0, y: 0, width: 370, height: 420)
        timeline.view.layoutIfNeeded()
        timeline.display([
            TimelineItem(id: "question", kind: .user, text: "Example?"),
            TimelineItem(id: "answer", kind: .assistant, text: "Try this.\n\n~~~swift\nlet value = 1\n~~~")
        ])
        while let task = timeline.rendering { await task.value }
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        list.layoutIfNeeded()
        let path = IndexPath(item: 1, section: 0)
        let cell = try XCTUnwrap(list.cellForItem(at: path))
        cell.layoutIfNeeded()
        let views = cell.contentView.subviews
        let handle = try XCTUnwrap(views.first { $0.accessibilityLabel == String(localized: "Drag code") })
        let copy = try XCTUnwrap(views.first { $0.accessibilityLabel == String(localized: "Copy code") } as? UIButton)
        XCTAssertNotNil(copy.menu)
        func menu(at point: CGPoint) -> UIContextMenuConfiguration? {
            timeline.collectionView(list, contextMenuConfigurationForItemAt: path, point: cell.contentView.convert(point, to: list))
        }
        XCTAssertNil(menu(at: handle.center))
        XCTAssertNil(menu(at: copy.center))
        XCTAssertNotNil(menu(at: CGPoint(x: cell.contentView.bounds.midX, y: handle.center.y)))
    }

    func testDistantImageLoadsAndOpensWhenItComesIntoView() async throws {
        let timeline = TimelineViewController()
        let loaded = expectation(description: "Load the first image after jumping to it")
        var opened: URL?
        timeline.workspaceThumbnail = { url in
            if url.absoluteString == "t3-file:./first.png" { loaded.fulfill() }
            return UIImage(systemName: "photo")
        }
        timeline.onOpenURL = { opened = $0 }
        timeline.view.frame = CGRect(x: 0, y: 0, width: 370, height: 420)
        timeline.view.layoutIfNeeded()
        let list = try XCTUnwrap(timeline.scrollView as? UICollectionView)
        let reply = "![First](./first.png)\n\n" + String(repeating: "Paragraph.\n\n", count: 200) + "![Last](./last.png)"
        timeline.display([TimelineItem(id: "answer", kind: .assistant, text: reply)])
        while let task = timeline.rendering { await task.value }
        let cell = try XCTUnwrap(list.cellForItem(at: IndexPath(item: 0, section: 0)))
        func button(_ name: String) -> UIButton? {
            list.layoutIfNeeded()
            cell.layoutIfNeeded()
            return cell.contentView.subviews.compactMap { $0 as? UIButton }.first { $0.accessibilityLabel == name }
        }
        XCTAssertNil(button("first.png"))
        XCTAssertNotNil(button("last.png"))
        timeline.jumpToMessage("answer")
        let first = try XCTUnwrap(button("first.png"))
        XCTAssertNil(button("last.png"))
        await fulfillment(of: [loaded], timeout: 2)
        first.sendActions(for: .touchUpInside)
        XCTAssertEqual(opened?.absoluteString, "t3-file:./first.png")
    }
}
