import CoreText
import UIKit

private let composerLetters = CharacterSet.letters.subtracting(.nonBaseCharacters)

extension UITextView {
  // insertText can bypass shouldChangeTextIn. Resolve the first letter before UIKit
  // draws it with the previous paragraph's alignment while waiting for the JS echo.
  func resolveComposerFirstLetter(growth: Int, styleFor: (Int, NSWritingDirection) -> NSParagraphStyle?) {
    let caret = selectedRange.location
    guard markedTextRange == nil, selectedRange.length == 0,
          caret > 0, caret <= textStorage.length else { return }
    let draft = textStorage.string as NSString
    let last = draft.rangeOfComposedCharacterSequence(at: caret - 1)
    let start = min(last.location, max(0, caret - growth))
    if start > 0, let previous = Unicode.Scalar(draft.character(at: start - 1)),
       composerLetters.contains(previous) { return }
    let line = draft.paragraphRange(for: last)
    let first = draft.rangeOfCharacter(from: composerLetters, options: [], range: line)
    guard first.location >= start, first.location < caret else { return }
    let remaining = NSRange(location: caret, length: NSMaxRange(line) - caret)
    guard draft.rangeOfCharacter(from: composerLetters, options: [], range: remaining).location == NSNotFound else { return }

    // Only the shared Markdown parser knows which letters inside delimiters are prose.
    let prefix = NSRange(location: line.location, length: first.location - line.location)
    let suffix = NSRange(location: NSMaxRange(first), length: NSMaxRange(line) - NSMaxRange(first))
    for marker in ["`", "$"] where draft.range(of: marker, options: [], range: prefix).location != NSNotFound {
      if draft.range(of: marker, options: [], range: suffix).location != NSNotFound { return }
    }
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
}
