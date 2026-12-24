internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridSwitchView: HybridSwitchViewSpec {
  typealias AllowedChildrenType = Never

  let view = SwitchHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var value: Bool = false {
    didSet { view.show(value) }
  }

  var disabled: Bool = false {
    didSet { view.control.isEnabled = !disabled }
  }

  var handlesTouches: Bool = true {
    didSet { view.control.isUserInteractionEnabled = handlesTouches }
  }

  var accessibilityTitle: String = "" {
    didSet { view.control.accessibilityLabel = accessibilityTitle.isEmpty ? nil : accessibilityTitle }
  }

  var trackColor: String = "" {
    didSet { view.control.onTintColor = cssColor(trackColor) }
  }

  var thumbColor: String = ""
  var offTrackColor: String = ""
  var offThumbColor: String = ""

  var appearance: String = "" {
    didSet {
      view.overrideUserInterfaceStyle =
        appearance == "dark" ? .dark : appearance == "light" ? .light : .unspecified
    }
  }

  func setOnChange(listener: (any Callback<(Bool), Void>)?) throws {
    view.onChange = listener
  }
}

final class SwitchHostView: UIView {
  let control = UISwitch()
  var onChange: (any Callback<(Bool), Void>)?
  private var value = false

  override init(frame: CGRect) {
    super.init(frame: frame)
    addSubview(control)
    control.addAction(
      UIAction { [weak self] _ in
        guard let self, control.isOn != value else { return }
        value = control.isOn
        onChange?.callAndForget(value)
      }, for: .valueChanged)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func show(_ next: Bool) {
    value = next
    guard window != nil else {
      control.setOn(next, animated: false)
      return
    }
    // A list draws its rows with animations turned off, so the change waits until that is over.
    DispatchQueue.main.async { [self] in
      if control.isOn != value { control.setOn(value, animated: true) }
    }
  }

  // The switch keeps its own size, which depends on the iOS version, at the end of the frame.
  override func layoutSubviews() {
    super.layoutSubviews()
    let size = control.intrinsicContentSize
    let isRightToLeft = effectiveUserInterfaceLayoutDirection == .rightToLeft
    control.frame = CGRect(
      x: isRightToLeft ? 0 : bounds.width - size.width, y: (bounds.height - size.height) / 2,
      width: size.width, height: size.height)
  }
}
