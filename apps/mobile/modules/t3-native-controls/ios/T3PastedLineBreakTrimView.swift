import ExpoModulesCore
import UIKit

/// Wraps one-line text fields. UIKit pastes a line break into such a field as a space, which a
/// masked secret would then carry unseen, so pasted text loses the line breaks at its ends here.
final class T3PastedLineBreakTrimView: ExpoView {
  // Fabric recycles text fields, so the delegate is taken off before this view leaves the window.
  private let fields = NSHashTable<UITextField>.weakObjects()

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { detach() } else { setNeedsLayout() }
  }

  override func didAddSubview(_ subview: UIView) {
    super.didAddSubview(subview)
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if window != nil { attach(in: self) }
  }

  private func attach(in view: UIView) {
    for subview in view.subviews {
      if let field = subview as? UITextField {
        guard field.pasteDelegate == nil else { continue }
        field.pasteDelegate = T3PastedLineBreakTrim.shared
        fields.add(field)
      } else {
        attach(in: subview)
      }
    }
  }

  private func detach() {
    for field in fields.allObjects where field.pasteDelegate === T3PastedLineBreakTrim.shared {
      field.pasteDelegate = nil
    }
    fields.removeAllObjects()
  }
}

final class T3PastedLineBreakTrim: NSObject, UITextPasteDelegate {
  static let shared = T3PastedLineBreakTrim()

  func textPasteConfigurationSupporting(
    _ textPasteConfigurationSupporting: UITextPasteConfigurationSupporting,
    combineItemAttributedStrings itemStrings: [NSAttributedString],
    for textRange: UITextRange
  ) -> NSAttributedString {
    NSAttributedString(
      string: itemStrings.map(\.string).joined().trimmingCharacters(in: .newlines))
  }
}
