internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridSecureTextFieldView: HybridSecureTextFieldViewSpec {
  typealias AllowedChildrenType = Never

  let view = SecureTextFieldHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var placeholder: String = "" {
    didSet { if placeholder != oldValue { styleDirty = true } }
  }

  var textColor: String = "" {
    didSet { if textColor != oldValue { styleDirty = true } }
  }

  var placeholderColor: String = "" {
    didSet { if placeholderColor != oldValue { styleDirty = true } }
  }

  var fontSize: Double = 17 {
    didSet { if fontSize != oldValue { styleDirty = true } }
  }

  var revealed: Bool = false {
    didSet { if revealed != oldValue { view.setRevealed(revealed) } }
  }

  var editable: Bool = true {
    didSet { view.field.isEnabled = editable }
  }

  private var styleDirty = true

  func clear() throws {
    view.field.text = ""
  }

  func focusField() throws {
    view.field.becomeFirstResponder()
  }

  func setOnChange(listener: (any Callback<(String), Void>)?) throws {
    view.onChange = listener
  }

  func setOnSubmit(listener: (any Callback<(String), Void>)?) throws {
    view.onSubmit = listener
  }

  func afterUpdate() {
    guard styleDirty else { return }
    styleDirty = false
    view.applyStyle(
      placeholder: placeholder,
      textColor: cssColor(textColor) ?? .label,
      placeholderColor: cssColor(placeholderColor) ?? .placeholderText,
      fontSize: fontSize > 0 ? fontSize : 17
    )
  }
}

/// A one-line UITextField kept out of the keyboard's learning, suggestions and password saving,
/// like apps/mobile's SecretTextInput.
final class SecureTextFieldHostView: UIView, UITextFieldDelegate {
  let field = UITextField()
  var onChange: (any Callback<(String), Void>)?
  var onSubmit: (any Callback<(String), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    field.isSecureTextEntry = true
    field.autocorrectionType = .no
    field.autocapitalizationType = .none
    field.spellCheckingType = .no
    field.smartDashesType = .no
    field.smartQuotesType = .no
    field.smartInsertDeleteType = .no
    // A one-time code is never offered as a strong password or saved to the keychain.
    field.textContentType = .oneTimeCode
    field.returnKeyType = .done
    field.clearButtonMode = .never
    field.delegate = self
    field.addTarget(self, action: #selector(textChanged), for: .editingChanged)
    addSubview(field)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if field.frame != bounds { field.frame = bounds }
  }

  func applyStyle(placeholder: String, textColor: UIColor, placeholderColor: UIColor, fontSize: Double) {
    field.textColor = textColor
    field.tintColor = textColor
    field.font = UIFont.systemFont(ofSize: CGFloat(fontSize))
    field.attributedPlaceholder = NSAttributedString(
      string: placeholder,
      attributes: [.foregroundColor: placeholderColor]
    )
  }

  func setRevealed(_ revealed: Bool) {
    // Toggling secure entry drops the text on the next keystroke unless it is set again.
    let text = field.text
    field.isSecureTextEntry = !revealed
    field.text = nil
    field.text = text
  }

  @objc private func textChanged() {
    onChange?.callAndForget(field.text ?? "")
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    onSubmit?.callAndForget(textField.text ?? "")
    return false
  }
}

/// UIKit pastes a line break into a one-line field as a space, which a masked secret would then
/// carry unseen, so pasted text loses the line breaks at its ends.
final class PastedLineBreakTrim: NSObject, UITextPasteDelegate {
  static let shared = PastedLineBreakTrim()

  func textPasteConfigurationSupporting(
    _ textPasteConfigurationSupporting: UITextPasteConfigurationSupporting,
    combineItemAttributedStrings itemStrings: [NSAttributedString],
    for textRange: UITextRange
  ) -> NSAttributedString {
    NSAttributedString(
      string: itemStrings.map(\.string).joined().trimmingCharacters(in: .newlines))
  }
}
