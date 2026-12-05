import UIKit
import XCTest
@testable import T3Code

final class MarkdownTests: XCTestCase {
    @MainActor
    func testNarrowCodeKeepsTheNumberTogetherWhenItFitsOnTheNextLine() {
        let code = "let limit = 12000"
        let text = ChatMarkdown.render("~~~swift\n" + code + "\n~~~")
        let number = (text.string as NSString).range(of: "12000")
        let start = (text.string as NSString).range(of: "let limit").location
        let prefix = text.attributedSubstring(from: NSRange(location: start, length: number.location + 2 - start))
        let storage = NSTextStorage(attributedString: text)
        let layout = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: ceil(prefix.size().width) + 20, height: 500))
        container.lineFragmentPadding = 0
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)
        layout.ensureLayout(for: container)
        let digits = layout.glyphRange(forCharacterRange: number, actualCharacterRange: nil)
        var line = NSRange()
        _ = layout.lineFragmentRect(forGlyphAt: digits.location, effectiveRange: &line)
        XCTAssertTrue(NSLocationInRange(NSMaxRange(digits) - 1, line))
        XCTAssertTrue(text.string.contains(code))
    }

    @MainActor
    func testSelectingTextDoesNotScrollInsideAFoldedMessage() {
        let view = MarkdownTextView()
        view.isEditable = false
        view.frame = CGRect(x: 0, y: 0, width: 320, height: 176)
        view.attributedText = ChatMarkdown.render(String(repeating: "A long message.\n\n", count: 40))
        view.layoutIfNeeded()
        let selection = NSRange(location: view.textStorage.length - 8, length: 7)
        view.selectedRange = selection
        view.layoutIfNeeded()
        view.contentOffset.y = 500
        view.setNeedsLayout()
        view.layoutIfNeeded()
        XCTAssertEqual(view.contentOffset, .zero)
        XCTAssertEqual(view.selectedRange, selection)
    }

    func testStreamingMeasurementMatchesFreshLayoutAfterWrappingResizingAndDivergingEdits() {
        let intro = "# Result\n\n![Diagram](./result.png)\n\n~~~swift\n"
        let code = String(repeating: "let message = \"A long line that wraps on phones\"\n", count: 30)
        let reply = intro + code
        let id = UUID().uuidString
        var previous: TimelineText?
        for metrics in [
            TimelineMetrics(width: 340, category: .large, workspacePreviews: true),
            TimelineMetrics(width: 720, category: .accessibilityMedium, workspacePreviews: true),
        ] {
            let first = TimelineItem(id: id, kind: .assistant, text: reply + "let", isStreaming: true)
            let branch = TimelineText(item: first, metrics: metrics, previous: previous)
            previous = branch
            for suffix in ["let a = 1", "let a = 1\n", "let a = 1\nprint(a)\n~~~\n\nDone"] {
                let item = TimelineItem(id: id, kind: .assistant, text: reply + suffix, isStreaming: true)
                let next = TimelineText(item: item, metrics: metrics, previous: previous)
                XCTAssertEqual(next.size, TimelineText(item: item, metrics: metrics).size)
                previous = next
            }
            let edited = TimelineItem(id: id, kind: .assistant, text: reply + "let b = 2", isStreaming: true)
            XCTAssertEqual(TimelineText(item: edited, metrics: metrics, previous: branch).size,
                           TimelineText(item: edited, metrics: metrics).size)
        }
    }

    func testStreamingMatchesSettledTextAcrossFencesEditsAndReferenceDefinitions() {
        let id = UUID().uuidString
        let intro = "# Résumé 👩🏽‍💻\n\nRead **this** [guide][docs].\n\n"
        let code = "~~~swift\nlet title = \"**literal**\"\n\nprint(title)"
        let messages = [
            intro + "Next",
            intro + "~~~swift",
            intro + code,
            intro + code + "\n~~~\n\n- First\n- Second",
            intro + code + "\n~~~\n\n[docs]: https://t3.codes",
            "Edited\n\nA different answer",
        ]
        for message in messages {
            let live = ChatMarkdown.render(message, streamingID: id)
            let settled = ChatMarkdown.render(message)
            XCTAssertEqual(live, settled)
            if message.contains("[docs]:") {
                let index = (live.string as NSString).range(of: "guide").location
                XCTAssertEqual((live.attribute(.link, at: index, effectiveRange: nil) as? URL)?.host, "t3.codes")
            }
        }
    }

    func testCodeSelectionSpansHighlightRunsButExcludesSurroundingText() throws {
        let source = "let café = \"hello\"\nprint(café)"
        let text = ChatMarkdown.render("Before\n\n~~~swift\n\(source)\n~~~\n\nAfter")
        let start = (text.string as NSString).range(of: "let").location
        let literal = (text.string as NSString).range(of: "hello").location
        var block = NSRange()
        let all = NSRange(location: 0, length: text.length)
        XCTAssertNotNil(text.attribute(.chatCodeBlock, at: literal, longestEffectiveRange: &block, in: all))
        XCTAssertEqual(text.attributedSubstring(from: block).string, source)
        let keywordColor = try XCTUnwrap(text.attribute(.foregroundColor, at: start, effectiveRange: nil) as? UIColor)
        XCTAssertNotEqual(keywordColor, text.attribute(.foregroundColor, at: literal, effectiveRange: nil) as? UIColor)
    }

    func testStreamingHighlightResumesBeforeAnOpenMultilineComment() {
        let id = UUID().uuidString
        let font = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular)
        let first = String(repeating: "let value = 7\n", count: 100) + "/* still\n"
        _ = ChatCode.highlight(first, language: "swift", font: font, streamingID: id)
        let complete = first + "let thisStayAComment = true\n*/\nlet actualCode = false"
        let live = ChatCode.highlight(complete, language: "swift", font: font, streamingID: id)
        XCTAssertEqual(live, ChatCode.highlight(complete, language: "swift", font: font))
    }

    func testOpenFenceKeepsCopyRangeAndMatchesFullParseAsItCloses() throws {
        let id = UUID().uuidString
        let intro = "First paragraph.\n\n"
        let code = String(repeating: "let café = 42\n", count: 100) + "let literal = \"```\""
        let open = intro + "~~~~swift\n" + code
        for message in [intro + "Start", open, open + "\n", open + "\n~~~~\n\nDone"] {
            let streamed = ChatMarkdown.render(message, streamingID: id, interactive: true)
            XCTAssertEqual(streamed, ChatMarkdown.render(message, interactive: true))
        }
        let text = ChatMarkdown.render(open, interactive: true)
        let copy = try XCTUnwrap(MarkdownAccessory.collect(in: text).first)
        let block = try XCTUnwrap(MarkdownCodeBlock(text, at: copy.index))
        XCTAssertEqual(block.source, code)
        XCTAssertEqual(block.markdown, "````swift\n\(code)\n````")
    }

    func testWorkspaceImagesReserveSpaceButExternalImagesStayLinks() throws {
        let source = "![Diagram](./docs/example.png)\n\n![Remote](https://example.org/image.png)"
        let text = ChatMarkdown.render(source, interactive: true, previews: true)
        let controls = MarkdownAccessory.collect(in: text)
        XCTAssertEqual(controls.map(\.image?.absoluteString), ["t3-file:./docs/example.png"])
        let remote = try XCTUnwrap(text.string.range(of: "Remote"))
        let link = text.attribute(.link, at: NSRange(remote, in: text.string).location, effectiveRange: nil) as? URL
        XCTAssertEqual(link?.host, "example.org")
        XCTAssertTrue(MarkdownAccessory.collect(in: ChatMarkdown.render(source, interactive: true)).isEmpty)
    }

    func testFileLinksKeepPositionsAndUnknownSchemesStayPlain() {
        let text = ChatMarkdown.render("[root](/src/App.swift:32) [relative](./A%20B.swift#L8) `src/main.ts:9` [skip](custom://thing)")
        var links: [URL] = []
        text.enumerateAttribute(.link, in: NSRange(location: 0, length: text.length)) { value, _, _ in
            if let url = value as? URL { links.append(url) }
        }
        XCTAssertEqual(links.map(\.absoluteString), ["t3-file:/src/App.swift:32", "t3-file:./A%20B.swift#L8", "t3-file:src/main.ts:9"])
    }

    func testTableAdaptsToWidthWithoutLosingColumnsOrLinks() throws {
        let source = "| File | Owner | State |\n|---|---|---|\n| [main.ts](./main.ts#L8) | | Ready |"
        let wide = ChatMarkdown.render(source, width: 600)
        let narrow = ChatMarkdown.render(source, width: 90)
        XCTAssertTrue(wide.string.contains("main.ts\t\tReady"))
        XCTAssertFalse(narrow.string.contains("\t"))
        XCTAssertTrue(narrow.string.contains("State  Ready"))
        for text in [wide, narrow] {
            let range = try XCTUnwrap(text.string.range(of: "main.ts"))
            let index = NSRange(range, in: text.string).location
            let url = try XCTUnwrap(text.attribute(.link, at: index, effectiveRange: nil) as? URL)
            XCTAssertEqual(url.absoluteString, "t3-file:./main.ts#L8")
            let target = WorkspaceLink(url)
            XCTAssertEqual(target.path, "./main.ts", url.absoluteString)
            XCTAssertEqual(target.line, 8, url.absoluteString)
        }
    }
}
