import UIKit
import XCTest
@testable import T3Code

final class MarkdownAccessibilityTests: XCTestCase {
    @MainActor
    func testReturningToScrolledOutputOnTheCoverKeepsTheTopLine() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        defer {
            window.isHidden = true
            previous?.makeKey()
        }
        let navigation = UINavigationController(rootViewController: UIViewController())
        window.rootViewController = navigation
        window.makeKeyAndVisible()
        let reader = OutputReaderController()
        reader.loadViewIfNeeded()
        let text = reader.text
        reader.display((0..<300).map { "Check \($0) " + String(repeating: "station ", count: 13) }.joined(separator: "\n"))

        func show(width: CGFloat) async {
            navigation.view.frame.size.width = width
            navigation.view.layoutIfNeeded()
            text.setNeedsLayout()
            navigation.pushViewController(reader, animated: false)
            navigation.view.layoutIfNeeded()
            await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
            window.layoutIfNeeded()
        }

        await show(width: 670)
        text.contentOffset.y = 1300
        let start = try XCTUnwrap(text.topReadingPosition)
        let offset = text.offset(from: text.beginningOfDocument, to: start.position)
        XCTAssertGreaterThan(offset, 0)
        navigation.popViewController(animated: false)
        navigation.view.layoutIfNeeded()
        await show(width: 466)
        let position = try XCTUnwrap(text.position(from: text.beginningOfDocument, offset: offset))
        let top = text.bounds.minY + text.adjustedContentInset.top
        XCTAssertEqual(text.caretRect(for: position).minY - top, start.distance, accuracy: 1)
    }

    @MainActor
    func testFindReachesOtherPartsOfAnAttachmentAndWraps() async throws {
        let reader = OutputReaderController()
        reader.loadViewIfNeeded()
        let lines = (0..<12_000).map { "📍 Passed test \($0)" }.joined(separator: "\r\n")
        reader.display(lines)
        let field = try XCTUnwrap(reader.find.subviews.compactMap { $0 as? UISearchTextField }.first)
        reader.find.open()
        field.text = "passed"
        field.sendActions(for: .editingChanged)
        await reader.find.searching?.value
        reader.find.back()
        let text = reader.text
        let last = (lines as NSString).range(of: "Passed", options: .backwards)
        XCTAssertEqual(text.searchOffset, last.location)
        XCTAssertEqual((text.text as NSString).substring(with: text.selectedRange), "Passed")
        reader.find.forward()
        XCTAssertEqual(text.searchOffset, (lines as NSString).range(of: "Passed").location)
    }

    @MainActor
    func testReadingWindowReachesTheEndOfOneWrappedRecord() throws {
        let view = InlineSourceTextView()
        view.frame = CGRect(x: 0, y: 0, width: 360, height: 430)
        view.isEditable = false
        view.text = String(repeating: "0123456789", count: 2_000) + "last"
        view.layoutIfNeeded()
        view.scrollRangeToVisible(NSRange(location: view.textStorage.length - 1, length: 1))
        view.layoutIfNeeded()
        let stops = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
        XCTAssertTrue(try XCTUnwrap(stops.last?.accessibilityLabel).hasSuffix("last"))
        XCTAssertLessThan(stops.compactMap(\.accessibilityLabel).joined().count, view.textStorage.length / 2)
    }

    @MainActor
    func testFullToolOutputReadsAcrossPagesAndOpensEachImage() async throws {
        let log = (0..<1_500).map { "Passed test \($0)" }.joined(separator: "\n")
        let image: JSON = ["type": "image", "mimeType": "image/png"]
        let item = TimelineItem(id: "tests", kind: .tool, text: log,
                                raw: ["type": "dynamic_tool", "output": .array([image, image])])
        let controller = TimelineToolController(item: item, load: nil)
        var opened: [Int] = []
        controller.openAttachment = { image, _ in
            if let index = image["resource"]["index"].int { opened.append(index) }
        }
        let text = try XCTUnwrap(controller.view.subviews.compactMap { $0 as? UITextView }.first)
        let formatted = expectation(forNotification: NSTextStorage.didProcessEditingNotification,
                                    object: text.textStorage) { note in
            guard let storage = note.object as? NSTextStorage, storage.length > 0 else { return false }
            return storage.attribute(.link, at: storage.length - 1, effectiveRange: nil) != nil
        }
        controller.view.frame = CGRect(x: 0, y: 0, width: 360, height: 430)
        controller.view.layoutIfNeeded()
        await fulfillment(of: [formatted], timeout: 5)
        text.layoutIfNeeded()
        func stops() throws -> [UIAccessibilityElement] {
            let result = try XCTUnwrap(text.accessibilityElements as? [UIAccessibilityElement])
            XCTAssertLessThan(result.count, 100)
            return result
        }
        let first = try stops()
        XCTAssertEqual(first.first?.accessibilityLabel, "Passed test 0")
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(first.first).accessibilityFrameInContainerSpace.minY, text.textContainerInset.top)
        let edge = try XCTUnwrap(first.last)
        edge.accessibilityElementDidBecomeFocused()
        XCTAssertGreaterThan(text.contentOffset.y, 0)
        XCTAssertTrue(try stops().contains { $0 === edge })
        edge.accessibilityElementDidLoseFocus()

        text.scrollRangeToVisible(NSRange(location: text.textStorage.length - 1, length: 1))
        text.layoutIfNeeded()
        let last = try stops()
        XCTAssertTrue(last.contains { $0.accessibilityLabel == "Passed test 1499" })
        for link in last where link.accessibilityTraits.contains(.link) {
            XCTAssertTrue(link.accessibilityActivate())
        }
        XCTAssertEqual(opened, [0, 1])
        XCTAssertNotNil(text.textLayoutManager)
        controller.findInOutput()
        let bar = try XCTUnwrap(controller.view.subviews.compactMap { $0 as? ToolFindBar }.first)
        let field = try XCTUnwrap(bar.subviews.compactMap { $0 as? UISearchTextField }.first)
        XCTAssertFalse(bar.isHidden)
        field.text = "Passed test 1499"
        field.sendActions(for: .editingChanged)
        await bar.searching?.value
        let result = (log as NSString).range(of: "Passed test 1499")
        XCTAssertEqual(text.selectedRange, result)
        XCTAssertNotNil(text.textStorage.attribute(.underlineStyle, at: result.location, effectiveRange: nil))
        bar.close()
        XCTAssertNil(text.textStorage.attribute(.underlineStyle, at: result.location, effectiveRange: nil))
        XCTAssertTrue(text.text.hasPrefix(log))
    }

    @MainActor
    private func reply() -> (UIScrollView, MarkdownTextView) {
        let source = (0..<120).map { index in
            """
            # Stop \(index)

            Read [the guide](https://example.org/\(index)) before changing this value.

            ~~~swift
            let limit = \(index)
            ~~~
            """
        }.joined(separator: "\n\n")
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 0, width: 390, height: 480))
        let view = MarkdownTextView()
        view.isEditable = false
        view.isSelectable = true
        scroll.addSubview(view)
        view.attributedText = ChatMarkdown.render(source, interactive: true)
        fit(view, in: scroll)
        return (scroll, view)
    }

    @MainActor
    private func fit(_ view: MarkdownTextView, in scroll: UIScrollView) {
        view.frame.size.width = scroll.bounds.width
        view.layoutIfNeeded()
        view.layoutManager.ensureLayout(for: view.textContainer)
        view.frame.size.height = ceil(view.layoutManager.usedRect(for: view.textContainer).maxY) + 1
        scroll.contentSize = view.frame.size
        view.layoutIfNeeded()
    }

    @MainActor
    func testReadingWindowPreservesLinksHeadingsCodeAndSelection() throws {
        let (scroll, view) = reply()
        var opened: URL?
        view.accessibilityOpenURL = { opened = $0 }
        view.selectedRange = NSRange(location: 0, length: 4)
        XCTAssertFalse(view.isAccessibilityElement)
        XCTAssertNil(view.accessibilityValue)
        XCTAssertNil(view.accessibilityAttributedValue)
        let stops = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
        XCTAssertLessThan(stops.count, 60)
        XCTAssertTrue(try XCTUnwrap(stops.first).accessibilityTraits.contains(.header))
        let link = try XCTUnwrap(stops.first { $0.accessibilityTraits.contains(.link) })
        XCTAssertTrue(link.accessibilityActivate())
        XCTAssertEqual(opened?.absoluteString, "https://example.org/0")
        let code = try XCTUnwrap(stops.first { $0.accessibilityLabel == "let limit = 0" })
        let actions = try XCTUnwrap(code.accessibilityCustomActions).map(\.name)
        XCTAssertTrue(actions.contains(String(localized: "Select text")))
        XCTAssertTrue(actions.contains(String(localized: "Copy code")))
        XCTAssertTrue(actions.contains(String(localized: "Copy as Markdown")))
        XCTAssertEqual(view.selectedRange, NSRange(location: 0, length: 4))

        // A same-length edit can invalidate a pending action.
        let range = (view.textStorage.string as NSString).range(of: "the guide")
        let replacement = try XCTUnwrap(URL(string: "https://example.org/b"))
        view.textStorage.addAttribute(.link, value: replacement, range: range)
        XCTAssertFalse(link.accessibilityActivate())
        let updated = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
        XCTAssertFalse(link.accessibilityActivate())
        XCTAssertTrue(try XCTUnwrap(updated.first { $0.accessibilityTraits.contains(.link) }).accessibilityActivate())
        XCTAssertEqual(opened, replacement)
        XCTAssertEqual(scroll.contentOffset, .zero)
    }

    @MainActor
    func testVoiceOverCanReadEverySectionInBothDirections() throws {
        let (scroll, view) = reply()
        for forward in [true, false] {
            var headings: Set<String> = []
            for _ in 0..<120 {
                let stops = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
                XCTAssertLessThan(stops.count, 60)
                for stop in stops where stop.accessibilityTraits.contains(.header) {
                    headings.insert(try XCTUnwrap(stop.accessibilityLabel))
                }
                let edge = try XCTUnwrap(forward ? stops.last : stops.first)
                let before = scroll.contentOffset
                edge.accessibilityElementDidBecomeFocused()
                let moved = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
                XCTAssertTrue(moved.contains { $0 === edge })
                edge.accessibilityElementDidLoseFocus()
                if scroll.contentOffset == before { break }
            }
            XCTAssertEqual(headings, Set((0..<120).map { "Stop \($0)" }))
        }
    }

    @MainActor
    func testFocusSurvivesStreamingAndWidthChanges() throws {
        let (scroll, view) = reply()
        let stops = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
        let code = try XCTUnwrap(stops.first { $0.accessibilityLabel == "let limit = 0" })
        var beganReading = false
        view.accessibilityBeginReading = { beganReading = true }
        code.accessibilityElementDidBecomeFocused()
        XCTAssertTrue(beganReading)
        let top = code.accessibilityFrameInContainerSpace.minY
        view.textStorage.append(NSAttributedString(string: "\nMore text"))
        scroll.frame.size.width = 195
        fit(view, in: scroll)
        let moved = try XCTUnwrap(view.accessibilityElements as? [UIAccessibilityElement])
        XCTAssertTrue(moved.contains { $0 === code })
        XCTAssertGreaterThan(code.accessibilityFrameInContainerSpace.minY, top)
        code.accessibilityElementDidLoseFocus()
    }
}
