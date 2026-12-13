import UIKit
import XCTest

@testable import T3Code

final class SourceInputTests: XCTestCase {
    @MainActor
    func testLinkIntoShortFileLeavesTheLastLineVisible() async throws {
        let editor = InlineSourceTextView()
        editor.frame = CGRect(x: 0, y: 80, width: 375, height: 480)
        editor.contentInsetAdjustmentBehavior = .never
        editor.isEditable = false
        try await editor.show(in: self)

        let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        let code = String(repeating: "let cost = time + distance\n", count: 15)
        let (styled, lines) = InlineSourceTextView.styleSource(code, language: "swift", font: font, indexed: false)
        editor.attributedText = styled
        editor.showLines(lines, font: font)
        editor.revealLine(number: 4)
        editor.layoutIfNeeded()
        CATransaction.flush()

        let last = try XCTUnwrap(editor.position(from: editor.endOfDocument, offset: -2))
        XCTAssertGreaterThanOrEqual(editor.contentSize.height, editor.caretRect(for: last).maxY)
    }

    @MainActor
    func testScrollingKeepsSourceVisibleBesideLineNumbers() async throws {
        let editor = InlineSourceTextView()
        editor.frame = CGRect(x: 0, y: 80, width: 320, height: 240)
        editor.isEditable = false
        editor.contentInsetAdjustmentBehavior = .never
        try await editor.show(in: self)
        editor.backgroundColor = .black
        editor.textColor = .white
        let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        editor.font = font
        editor.text = String(repeating: "let total = distance + offset\n", count: 200)
        editor.showLines(InlineSourceTextView.lines(in: editor.text), font: font)
        editor.layoutIfNeeded()
        editor.beginReadingScroll()

        // TextKit can return correct positions while showing only the gutter. Sample just the code.
        let bitmap = try XCTUnwrap(CGContext(data: nil, width: 128, height: 96, bitsPerComponent: 8, bytesPerRow: 128,
            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
        let pixels = UnsafeBufferPointer(start: try XCTUnwrap(bitmap.data).assumingMemoryBound(to: UInt8.self), count: 128 * 96)
        for y in stride(from: 100, through: 220, by: 5) {
            editor.contentOffset.y = CGFloat(y)
            editor.layoutIfNeeded()
            CATransaction.flush()
            bitmap.saveGState()
            defer { bitmap.restoreGState() }
            bitmap.translateBy(x: -96, y: -editor.bounds.minY - 72)
            editor.layer.render(in: bitmap)
            guard pixels.contains(where: { $0 > 80 }) else { return XCTFail("Source disappeared at \(y)") }
        }
    }

    @MainActor
    func testFoldKeepsTheStartOfTheFileVisibleWhenTheCaretStillFits() async throws {
        let editor = InlineSourceTextView()
        editor.frame = CGRect(x: 0, y: 0, width: 430, height: 300)
        editor.contentInsetAdjustmentBehavior = .never
        try await editor.show(in: self)
        editor.font = .monospacedSystemFont(ofSize: 15, weight: .regular)
        let line = "let value = 1\n"
        editor.text = String(repeating: line, count: 40)
        XCTAssertTrue(editor.becomeFirstResponder())
        editor.selectedRange = NSRange(location: 4 * line.utf16.count, length: 0)
        editor.contentOffset = .zero
        editor.revealSelectionOnLayout()
        editor.layoutIfNeeded()

        editor.frame.size = CGSize(width: 678, height: 146)
        // UIKit can scroll the editor again after the new keyboard has settled.
        editor.contentOffset.y = 34
        editor.layoutIfNeeded()
        XCTAssertEqual(editor.contentOffset.y, 0, accuracy: 1)

        editor.frame.size.height = 70
        editor.layoutIfNeeded()
        let caret = try XCTUnwrap(editor.selectedTextRange)
        XCTAssertTrue(editor.bounds.contains(editor.caretRect(for: caret.start)))
        editor.frame.size.height = 146
        editor.layoutIfNeeded()
        XCTAssertEqual(editor.contentOffset.y, 0, accuracy: 1)

        editor.beginReadingScroll()
        editor.contentOffset.y = 34
        editor.layoutIfNeeded()
        XCTAssertEqual(editor.contentOffset.y, 34, accuracy: 1)
        XCTAssertTrue(editor.bounds.contains(editor.caretRect(for: caret.start)))
        editor.rememberReadingPosition()

        // The keyboard can center a still-visible caret both during and after the fold.
        editor.frame.size = CGSize(width: 430, height: 300)
        editor.contentOffset.y = 0
        editor.layoutIfNeeded()
        XCTAssertEqual(editor.contentOffset.y, 34, accuracy: 1)
        editor.contentOffset.y = 0
        editor.layoutIfNeeded()
        XCTAssertEqual(editor.contentOffset.y, 34, accuracy: 1)
        editor.contentOffset.y = 0
        editor.finishAutomaticScroll()
        XCTAssertEqual(editor.contentOffset.y, 34, accuracy: 1)

        editor.selectedRange = NSRange(location: 0, length: 0)
        editor.contentOffset.y = 0
        editor.finishAutomaticScroll()
        XCTAssertEqual(editor.contentOffset.y, 0, accuracy: 1)
    }

    @MainActor
    func testKeyboardRowKeepsTheInsertionVisibleUnlessTheReaderScrolledAway() async throws {
        let editor = InlineSourceTextView()
        editor.frame = CGRect(x: 0, y: 0, width: 430, height: 300)
        try await editor.show(in: self)
        editor.font = .monospacedSystemFont(ofSize: 15, weight: .regular)
        editor.text = String(repeating: "let value = 1\n", count: 180) + "// Fold notes: abcdefghijklmnopqrstuvwxyzabcdefghijklm"
        XCTAssertTrue(editor.becomeFirstResponder())
        editor.selectedRange = NSRange(location: editor.textStorage.length, length: 0)
        editor.layoutIfNeeded()
        func caret() -> CGRect { editor.caretRect(for: editor.endOfDocument) }
        editor.contentOffset.y = caret().maxY - editor.bounds.height + 2
        editor.layoutIfNeeded()
        XCTAssertTrue(editor.bounds.contains(caret()))

        editor.frame.size.height -= 44
        editor.layoutIfNeeded()
        XCTAssertTrue(editor.bounds.contains(caret()))

        // UIKit can apply a final scroll offset after the cover has finished resizing.
        editor.revealSelectionOnLayout()
        editor.frame.size = CGSize(width: 678, height: 134)
        editor.layoutIfNeeded()
        editor.layoutManager.ensureLayout(for: editor.textContainer)
        editor.contentOffset.y = caret().maxY - editor.bounds.height - 24
        editor.layoutIfNeeded()
        XCTAssertTrue(editor.bounds.contains(caret()))

        editor.beginReadingScroll()
        editor.contentOffset.y = 450
        editor.layoutIfNeeded()
        editor.rememberReadingPosition()
        let reading = try XCTUnwrap(editor.sourcePosition)
        XCTAssertEqual(reading.showsCaret, false)
        editor.frame.size.height += 44
        editor.layoutIfNeeded()
        XCTAssertFalse(editor.bounds.intersects(caret()))
        editor.contentOffset.y = 0
        editor.restore(reading)
        XCTAssertEqual(editor.contentOffset.y, 450, accuracy: 1)
        editor.contentOffset.y = caret().maxY - editor.bounds.height
        editor.finishAutomaticScroll()
        XCTAssertEqual(editor.contentOffset.y, 450, accuracy: 1)
        editor.revealSelectionOnLayout()
        // The recovery write can run before the first layout after a keystroke.
        let pending = try XCTUnwrap(editor.sourcePosition)
        XCTAssertEqual(pending.showsCaret, true)
        editor.restore(pending)
        editor.layoutIfNeeded()
        XCTAssertTrue(editor.bounds.contains(caret()))
    }

    private final class Draft: NSObject, UITextViewDelegate {
        var text: String?
        func textViewDidChange(_ textView: UITextView) { text = textView.text }
    }

    @MainActor
    func testReplaceEditsTheChosenMatchAndUndoRestoresTheDraftWhileSearchHasFocus() async throws {
        let editor = InlineSourceTextView()
        editor.frame = CGRect(x: 0, y: 100, width: 400, height: 240)
        try await editor.show(in: self)
        let draft = Draft()
        editor.delegate = draft
        let original = "// 🗺️\r\nlet map = load(map) ?? map"
        editor.text = original
        editor.selectedRange = NSRange(location: 0, length: 0)
        let find = ToolFindBar(text: editor)
        editor.searchBar = find
        editor.superview?.addSubview(find)
        find.open(replacing: true)
        let query = try XCTUnwrap(find.subviews.compactMap { $0 as? UISearchTextField }.first)
        query.text = "map"
        query.sendActions(for: .editingChanged)
        await find.searching?.value
        find.forward()
        let target = editor.selectedRange
        let row = try XCTUnwrap(find.subviews.compactMap { $0 as? SourceReplacement }.first)
        XCTAssertTrue(row.field.becomeFirstResponder())
        row.field.text = "savedMap"
        let replace = try XCTUnwrap(row.arrangedSubviews.compactMap { $0 as? UIButton }.first)
        // After a manual scroll, the first tap must show the target before changing it.
        editor.beginReadingScroll()
        replace.sendActions(for: .touchUpInside)
        XCTAssertEqual(editor.text, original)
        replace.sendActions(for: .touchUpInside)
        await find.searching?.value
        XCTAssertEqual(draft.text, "// 🗺️\r\nlet map = load(savedMap) ?? map")
        let undo = try XCTUnwrap(editor.undoManager)
        undo.undo()
        await find.searching?.value
        XCTAssertEqual(draft.text, original)
        XCTAssertEqual(editor.searchOffset, target.location)

        let before = editor.selectedRange.location
        let replaced = original.replacingOccurrences(of: "map", with: "savedMap")
        let after = (replaced as NSString).range(of: "savedMap", options: .backwards).location
        editor.replaceDocument(with: replaced, caret: after)
        undo.undo()
        XCTAssertEqual(draft.text, original)
        XCTAssertEqual(editor.selectedRange, NSRange(location: before, length: 0))
        undo.redo()
        XCTAssertEqual(draft.text, replaced)
        XCTAssertEqual(editor.selectedRange, NSRange(location: after, length: 0))
        await find.searching?.value
    }

    @MainActor
    func testRestoringAfterReflowKeepsTheSameTextAtTheTopAndTheSelection() throws {
        let editor = InlineSourceTextView()
        editor.font = .monospacedSystemFont(ofSize: 14, weight: .regular)
        editor.frame = CGRect(x: 0, y: 0, width: 320, height: 240)
        editor.text = (0..<80).map { "let value\($0) = computeResult(\($0), options: .all) // 🗺️" }.joined(separator: "\n")
        let selection = (editor.text as NSString).range(of: "value20")
        editor.selectedRange = selection
        editor.layoutIfNeeded()
        let start = try XCTUnwrap(editor.position(from: editor.beginningOfDocument, offset: selection.location))
        editor.contentOffset.y = editor.caretRect(for: start).minY - 80
        let saved = try XCTUnwrap(editor.sourcePosition)
        XCTAssertGreaterThan(saved.anchor, 0)

        let copy = try JSONDecoder().decode(SourcePosition.self, from: JSONEncoder().encode(saved))
        editor.frame.size.width = 580
        editor.selectedRange = NSRange(location: 0, length: 0)
        editor.contentOffset = .zero
        editor.restore(copy)
        let anchor = try XCTUnwrap(editor.position(from: editor.beginningOfDocument, offset: saved.anchor))
        XCTAssertEqual(editor.selectedRange, selection)
        XCTAssertEqual(editor.caretRect(for: anchor).minY - editor.bounds.minY - editor.adjustedContentInset.top,
                       saved.distance, accuracy: 1)

        editor.restore(SourcePosition(selection: NSRange(location: 1, length: .max), anchor: 0, distance: 0))
        XCTAssertEqual(editor.selectedRange, selection)
    }

    @MainActor
    func testCodeKeysKeepSelectedUnicodeAndIndentCRLFLinesAsOneEdit() async throws {
        let editor = InlineSourceTextView()
        editor.frame = CGRect(x: 0, y: 0, width: 320, height: 240)
        try await editor.show(in: self)
        let original = "if ready {\r\n\tshow(🧩)\r\n\treturn\r\n}"
        let draft = Draft()
        editor.delegate = draft
        editor.text = original
        XCTAssertTrue(editor.becomeFirstResponder())
        let undo = try XCTUnwrap(editor.undoManager)
        let symbol = (original as NSString).range(of: "🧩")
        editor.selectedRange = symbol
        // Separate taps arrive in separate events. Let UIKit finish the first edit.
        let closed = expectation(forNotification: .NSUndoManagerDidCloseUndoGroup, object: undo)
        editor.wrapSelection("[", "]")
        await fulfillment(of: [closed], timeout: 2)
        XCTAssertEqual(editor.text, "if ready {\r\n\tshow([🧩])\r\n\treturn\r\n}")
        XCTAssertEqual(draft.text, editor.text)
        XCTAssertEqual((editor.text as NSString).substring(with: editor.selectedRange), "🧩")
        editor.moveCaret(.left)
        XCTAssertEqual(editor.selectedRange, NSRange(location: symbol.location + 1, length: 0))
        editor.moveCaret(.right)
        XCTAssertEqual(editor.selectedRange, NSRange(location: NSMaxRange(symbol) + 1, length: 0))
        let wrapped = try XCTUnwrap(editor.text)
        editor.selectedRange = (wrapped as NSString).range(of: "show([🧩])\r\n\treturn")
        editor.indentSelection()
        XCTAssertEqual(editor.text, "if ready {\r\n\t\tshow([🧩])\r\n\t\treturn\r\n}")
        XCTAssertEqual(draft.text, editor.text)
        undo.undo()
        XCTAssertEqual(editor.text, wrapped)
        undo.undo()
        XCTAssertEqual(editor.text, original)
        undo.redo()
        XCTAssertEqual(editor.text, wrapped)
        undo.redo()
        XCTAssertEqual(editor.text, "if ready {\r\n\t\tshow([🧩])\r\n\t\treturn\r\n}")
    }
}
