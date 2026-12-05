import UIKit
import XCTest
@testable import T3Code

final class MarkdownAccessibilityTests: XCTestCase {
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
