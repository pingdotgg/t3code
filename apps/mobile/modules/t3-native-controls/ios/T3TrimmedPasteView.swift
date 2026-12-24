import ExpoModulesCore
import UIKit

/// Wraps a one-line text field. UIKit turns a pasted line break into a space there, which JS cannot
/// tell from a typed one, so the breaks at the ends of a paste are dropped before UIKit inserts it.
final class T3TrimmedPasteView: ExpoView, UITextPasteDelegate {
  private weak var field: UITextField?

  override func didMoveToWindow() {
    super.didMoveToWindow()
    // Fabric recycles text fields, so the delegate comes off again on unmount.
    if field?.pasteDelegate === self { field?.pasteDelegate = nil }
    field = window == nil ? nil : Self.findField(in: self)
    field?.pasteDelegate = self
  }

  func textPasteConfigurationSupporting(
    _ textPasteConfigurationSupporting: any UITextPasteConfigurationSupporting,
    transform item: any UITextPasteItem
  ) {
    guard item.itemProvider.canLoadObject(ofClass: NSString.self) else {
      item.setDefaultResult()
      return
    }
    _ = item.itemProvider.loadObject(ofClass: NSString.self) { text, _ in
      let trimmed = (text as? String)?.trimmingCharacters(in: .newlines)
      DispatchQueue.main.async {
        if let trimmed { item.setResult(string: trimmed) } else { item.setDefaultResult() }
      }
    }
  }

  private static func findField(in view: UIView) -> UITextField? {
    for subview in view.subviews {
      if let field = subview as? UITextField ?? findField(in: subview) { return field }
    }
    return nil
  }
}
