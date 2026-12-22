import UIKit
import XCTest

@testable import T3Code

extension InlineSourceTextView {
    func show(in test: XCTestCase) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let host = AppearanceObserver()
        window.rootViewController = host
        inputView = UIView(frame: .zero)
        host.view.addSubview(self)
        await host.waitForAppearance(in: test) { window.makeKeyAndVisible() }
        test.addTeardownBlock { @MainActor in
            self.resignFirstResponder()
            window.isHidden = true
            previous?.makeKey()
        }
    }
}

final class InlineEditorTests: XCTestCase {
    @MainActor
    func testWrappedSourceFollowsIndentAndLeavesBlankLinesAtTheMargin() async throws {
        let text = InlineSourceTextView()
        text.frame = CGRect(x: 0, y: 0, width: 240, height: 320)
        try await text.show(in: self)
        let words = String(repeating: "abc ", count: 10)
        let source = " \t\(words)\r\n\n\(words)\n" + String(repeating: " ", count: 64) + "b"
        for category in [UIContentSizeCategory.large, .extraExtraExtraLarge] {
            let font = ReadingSizes().codeFont(for: category)
            let (styled, starts) = await WorkspaceDocument.format(
                source, markdown: false, indexed: false, language: "swift", font: font,
                sizes: ReadingSizes(), category: category, width: text.bounds.width)
            let lines = try XCTUnwrap(starts)
            guard lines.count == 4 else { return XCTFail("Expected four source lines, including the blank line") }
            text.attributedText = styled
            text.showLines(lines, font: font)
            text.layoutIfNeeded()
            func caret(_ offset: Int) throws -> CGRect {
                text.caretRect(for: try XCTUnwrap(text.position(from: text.beginningOfDocument, offset: offset)))
            }
            for start in [2, lines[2]] {
                let code = try caret(start)
                let offsets = start..<(start + words.utf16.count)
                let wrapped = try XCTUnwrap(offsets.first { try caret($0).minY > code.midY })
                let column = try caret(start + 1).minX - code.minX
                // At a soft break UIKit can place the boundary caret on the preceding row.
                XCTAssertEqual(try caret(wrapped).minX - code.minX, 2 * column, accuracy: column + 1)
            }
            XCTAssertEqual(try caret(lines[1]).minX, try caret(0).minX, accuracy: 1)
            let deep = try XCTUnwrap(styled.attribute(.paragraphStyle, at: lines[3], effectiveRange: nil) as? NSParagraphStyle)
            XCTAssertLessThan(deep.headIndent, text.bounds.width / 2)
            let all = try XCTUnwrap(text.textRange(from: text.beginningOfDocument, to: text.endOfDocument))
            XCTAssertTrue(try XCTUnwrap(text.text(in: all)).utf8.elementsEqual(source.utf8))
        }
    }

    @MainActor
    func testColoringKeepsSelectionAndUndoAcrossWrappedUnicodeLines() async throws {
        let text = InlineSourceTextView()
        text.frame = CGRect(x: 0, y: 0, width: 240, height: 320)
        try await text.show(in: self)
        let original = "// 🧩 " + String(repeating: "wrapped ", count: 15) + "\r\nlet value = 1\n"
        text.text = original
        XCTAssertTrue(text.becomeFirstResponder())
        let range = (original as NSString).range(of: "1")
        text.selectedRange = range
        text.insertText("42")
        let selection = text.selectedRange
        let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
        let (styled, starts) = InlineSourceTextView.styleSource(text.text, language: "swift", font: font, indexed: false)
        XCTAssertEqual(starts, [0, (original as NSString).range(of: "let").location, text.textStorage.length])
        text.applyCodeStyle(styled)
        text.showLines(starts, font: font)
        text.layoutIfNeeded()
        XCTAssertEqual(text.selectedRange, selection)
        XCTAssertEqual(text.text, original.replacingOccurrences(of: "1", with: "42"))
        let undo = try XCTUnwrap(text.undoManager)
        XCTAssertTrue(undo.canUndo)
        undo.undo()
        XCTAssertEqual(text.text, original)
        text.applyCodeStyle(InlineSourceTextView.styleSource(text.text, language: "swift", font: font, indexed: true).0)
        undo.redo()
        XCTAssertEqual(text.text, original.replacingOccurrences(of: "1", with: "42"))
    }
}
