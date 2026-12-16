internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridSliderView: HybridSliderViewSpec {
  typealias AllowedChildrenType = Never

  let view = SteppedSlider()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var min = 0.0
  var max = 1.0
  var step = 1.0
  var value = 0.0
  var label = ""
  var valueLabel = ""
  var tint = ""

  func setOnChange(listener: (any Callback<(Double), Void>)?) {
    view.onChange = listener
  }

  func afterUpdate() {
    view.minimumValue = Float(min)
    view.maximumValue = Float(max)
    view.step = Float(step)
    view.committedValue = Float(value)
    if !view.isTracking { view.value = Float(value) }
    view.tintColor = cssColor(tint)
    view.accessibilityLabel = label
    view.accessibilityValue = valueLabel
  }
}

final class SteppedSlider: UISlider {
  var step: Float = 1
  var committedValue: Float = 0
  var onChange: (any Callback<(Double), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isContinuous = false
    addTarget(self, action: #selector(commit), for: .valueChanged)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func accessibilityIncrement() {
    value += step
    commit()
  }

  override func accessibilityDecrement() {
    value -= step
    commit()
  }

  @objc private func commit() {
    value = minimumValue + ((value - minimumValue) / step).rounded() * step
    guard value != committedValue else { return }
    committedValue = value
    UISelectionFeedbackGenerator().selectionChanged()
    onChange?.callAndForget(Double(value))
  }
}
