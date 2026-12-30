import CoreText
import UIKit

private let composerLetters = CharacterSet.letters.subtracting(.nonBaseCharacters)

protocol ComposerParagraphRange {
  var start: Int { get }
  var end: Int { get }
  var block: String? { get }
  var writingDirection: NSWritingDirection { get }
}

// The caret has already collapsed by textViewDidChange. Net length misses replacements.
final class ComposerEdit: NSObject, NSTextStorageDelegate {
  private(set) var range = NSRange()
  private var replacedLength = 0

  func proseDirection(
    _ resolved: NSWritingDirection?, in paragraphs: [some ComposerParagraphRange],
    lineStart: Int, textView: UITextView, sourceOffset: (Int) -> Int
  ) -> NSWritingDirection? {
    let offset = sourceOffset(lineStart)
    if let index = paragraphs.lastIndex(where: { $0.start <= offset }) {
      let paragraph = paragraphs[index]
      if paragraph.block == "end" && offset < paragraph.end { return nil }
      if paragraph.block == "body" {
        // A replacement or a new line above the opening fence can inherit its stale offset.
        let continuation = index > 0 && paragraphs[index - 1].block == "body"
        if continuation || lineStart != range.location || offset > paragraph.start { return nil }
        if resolved == nil {
          guard range.length > 0, replacedLength >= paragraph.end - paragraph.start else { return nil }
          let inserted = (textView.textStorage.string as NSString).substring(with: range).trimmingCharacters(in: .whitespaces)
          if inserted.hasPrefix("```") || inserted.hasPrefix("~~~") || inserted.hasPrefix("$$") { return nil }
        }
      }
    }
    if let resolved { return resolved }
    // The previous line may be newer than the ranges. Only skip a block at its actual closing line.
    return textView.precedingDirection(before: lineStart) { previousStart in
      let previous = sourceOffset(previousStart)
      guard let prior = paragraphs.last(where: { $0.start <= previous }),
            prior.start == previous, prior.block == "end" else { return nil }
      return paragraphs.last(where: { $0.start < previous && $0.block == nil })?.writingDirection ?? .leftToRight
    }
  }

  func textStorage(
    _ textStorage: NSTextStorage, didProcessEditing editedMask: NSTextStorage.EditActions,
    range editedRange: NSRange, changeInLength delta: Int
  ) {
    guard editedMask.contains(.editedCharacters) else { return }
    range = editedRange
    replacedLength = editedRange.length - delta
  }
}

extension UITextView {
  // insertText can bypass shouldChangeTextIn. Resolve a single word before UIKit
  // draws it with the previous paragraph's alignment while waiting for the JS echo.
  func resolveComposerFirstLetter(edit: NSRange, styleFor: (Int, NSWritingDirection?) -> NSParagraphStyle?) {
    let caret = selectedRange.location
    guard markedTextRange == nil, selectedRange.length == 0,
          NSMaxRange(edit) == caret, caret <= textStorage.length else { return }
    let draft = textStorage.string as NSString
    if edit.location > 0, let previous = Unicode.Scalar(draft.character(at: edit.location - 1)),
       composerLetters.contains(previous) { return }
    let line = draft.paragraphRange(for: edit)
    guard line.length > 0 else { return }
    let first = draft.rangeOfCharacter(from: composerLetters, options: [], range: line)
    let direction: NSWritingDirection?
    if first.location == NSNotFound {
      direction = nil
    } else {
      let remaining = NSRange(location: caret, length: NSMaxRange(line) - caret)
      guard NSLocationInRange(first.location, edit),
            draft.rangeOfCharacter(from: composerLetters, options: [], range: remaining).location == NSNotFound,
            isComposerProse(draft, line: line, edit: edit, first: first) else { return }
      let glyphs = CTLineCreateWithAttributedString(NSAttributedString(string: draft.substring(with: first)))
      guard let runs = CTLineGetGlyphRuns(glyphs) as? [CTRun], let run = runs.first else { return }
      direction = CTRunGetStatus(run).contains(.rightToLeft) ? .rightToLeft : .leftToRight
    }
    guard let style = styleFor(line.location, direction) else { return }
    let current = textStorage.attribute(.paragraphStyle, at: line.location, effectiveRange: nil) as? NSParagraphStyle
    if current != style {
      textStorage.addAttribute(.paragraphStyle, value: style, range: line)
      typingAttributes[.paragraphStyle] = style
    }
  }

  func precedingDirection(
    before start: Int, blockDirection: (Int) -> NSWritingDirection? = { _ in nil }
  ) -> NSWritingDirection {
    guard start > 0 else { return .natural }
    let previous = (textStorage.string as NSString).paragraphRange(for: NSRange(location: start - 1, length: 1))
    if let direction = blockDirection(previous.location) { return direction }
    let style = textStorage.attribute(.paragraphStyle, at: previous.location, effectiveRange: nil) as? NSParagraphStyle
    return style?.baseWritingDirection ?? .natural
  }

  private func isComposerProse(_ draft: NSString, line: NSRange, edit: NSRange, first: NSRange) -> Bool {
    // Leave URLs, mixed prose and Markdown pastes to the shared parser.
    if edit.length > 1 {
      let insertion = draft.substring(with: edit).trimmingCharacters(in: .whitespaces)
      guard insertion.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
            !insertion.contains("\u{2013}"), !insertion.contains("\u{2014}"),
            !insertion.contains("://"), !insertion.contains("`"), !insertion.contains("$") else { return false }
    }
    let prefix = NSRange(location: line.location, length: first.location - line.location)
    let suffix = NSRange(location: NSMaxRange(first), length: NSMaxRange(line) - NSMaxRange(first))
    for marker in ["`", "$"] where draft.range(of: marker, options: [], range: prefix).location != NSNotFound {
      let delimiter = Character(marker)
      let runs = draft.substring(with: prefix).split(whereSeparator: { $0 != delimiter })
      if !runs.count.isMultiple(of: 2), draft.range(of: marker, options: [], range: suffix).location != NSNotFound { return false }
    }
    return true
  }
}
