import CoreText
import UIKit

private let composerLetters = CharacterSet.letters.subtracting(.nonBaseCharacters)

// The caret has already collapsed by textViewDidChange. Net length misses replacements.
final class ComposerEdit: NSObject, NSTextStorageDelegate {
  private(set) var range = NSRange()

  func textStorage(
    _ textStorage: NSTextStorage, didProcessEditing editedMask: NSTextStorage.EditActions,
    range editedRange: NSRange, changeInLength delta: Int
  ) {
    if editedMask.contains(.editedCharacters) { range = editedRange }
  }
}

extension UITextView {
  // insertText can bypass shouldChangeTextIn. Resolve a single word before UIKit
  // draws it with the previous paragraph's alignment while waiting for the JS echo.
  func resolveComposerFirstLetter(edit: NSRange, styleFor: (Int, NSWritingDirection) -> NSParagraphStyle?) {
    let caret = selectedRange.location
    guard markedTextRange == nil, selectedRange.length == 0,
          NSMaxRange(edit) == caret, caret <= textStorage.length else { return }
    let draft = textStorage.string as NSString
    if edit.length == 0 {
      guard let style = styleFor(edit.location, .natural) else { return }
      let line = draft.paragraphRange(for: edit)
      if line.length > 0,
         draft.rangeOfCharacter(from: composerLetters, options: [], range: line).location == NSNotFound {
        textStorage.addAttribute(.paragraphStyle, value: style, range: line)
        typingAttributes[.paragraphStyle] = style
      }
      return
    }
    if edit.location > 0, let previous = Unicode.Scalar(draft.character(at: edit.location - 1)),
       composerLetters.contains(previous) { return }
    let line = draft.paragraphRange(for: edit)
    let first = draft.rangeOfCharacter(from: composerLetters, options: [], range: line)
    guard NSLocationInRange(first.location, edit) else { return }
    let remaining = NSRange(location: caret, length: NSMaxRange(line) - caret)
    guard draft.rangeOfCharacter(from: composerLetters, options: [], range: remaining).location == NSNotFound,
          isComposerProse(draft, line: line, edit: edit, first: first) else { return }

    let glyphs = CTLineCreateWithAttributedString(NSAttributedString(string: draft.substring(with: first)))
    guard let runs = CTLineGetGlyphRuns(glyphs) as? [CTRun], let run = runs.first else { return }
    let direction: NSWritingDirection = CTRunGetStatus(run).contains(.rightToLeft) ? .rightToLeft : .leftToRight
    guard let style = styleFor(line.location, direction) else { return }
    let current = textStorage.attribute(.paragraphStyle, at: first.location, effectiveRange: nil) as? NSParagraphStyle
    if current != style {
      textStorage.addAttribute(.paragraphStyle, value: style, range: line)
      typingAttributes[.paragraphStyle] = style
    }
  }

  private func isComposerProse(_ draft: NSString, line: NSRange, edit: NSRange, first: NSRange) -> Bool {
    // Leave URLs, mixed prose and Markdown pastes to the shared parser.
    if edit.length > 1 {
      let insertion = draft.substring(with: edit).trimmingCharacters(in: .whitespaces)
      guard insertion.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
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
