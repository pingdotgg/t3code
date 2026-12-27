import CoreText
import UIKit

extension UITextView {
  // insertText can bypass shouldChangeTextIn. Resolve the first letter before UIKit
  // draws it with the previous paragraph's alignment while waiting for the JS echo.
  func resolveComposerFirstLetter(styleFor: (Int, NSWritingDirection) -> NSParagraphStyle?) {
    let caret = selectedRange.location
    guard markedTextRange == nil, selectedRange.length == 0,
          caret > 0, caret <= textStorage.length else { return }
    let draft = textStorage.string as NSString
    let letter = draft.rangeOfComposedCharacterSequence(at: caret - 1)
    if letter.location > 0, let previous = Unicode.Scalar(draft.character(at: letter.location - 1)),
       CharacterSet.letters.contains(previous) { return }
    let line = draft.paragraphRange(for: letter)
    let first = draft.rangeOfCharacter(from: .letters, options: [], range: line)
    guard first.location == letter.location else { return }
    let remaining = NSRange(location: caret, length: NSMaxRange(line) - caret)
    guard draft.rangeOfCharacter(from: .letters, options: [], range: remaining).location == NSNotFound else { return }

    let glyphs = CTLineCreateWithAttributedString(NSAttributedString(string: draft.substring(with: letter)))
    guard let runs = CTLineGetGlyphRuns(glyphs) as? [CTRun], let run = runs.first else { return }
    let direction: NSWritingDirection = CTRunGetStatus(run).contains(.rightToLeft) ? .rightToLeft : .leftToRight
    guard let style = styleFor(letter.location, direction) else { return }
    let current = textStorage.attribute(.paragraphStyle, at: letter.location, effectiveRange: nil) as? NSParagraphStyle
    if current != style {
      textStorage.addAttribute(.paragraphStyle, value: style, range: line)
      typingAttributes[.paragraphStyle] = style
    }
  }
}
