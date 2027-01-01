internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridSegmentedControlView: HybridSegmentedControlViewSpec {
  typealias AllowedChildrenType = Never

  let view = SegmentedControlHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var labels: [String] = [] {
    didSet {
      guard labels != oldValue else { return }
      labelsDirty = true
    }
  }

  var selectedIndex: Double = -1 {
    didSet {
      guard selectedIndex != oldValue else { return }
      selectionDirty = true
    }
  }

  var apportionsSegmentWidthsByContent: Bool = false {
    didSet {
      guard apportionsSegmentWidthsByContent != oldValue else { return }
      sizingDirty = true
    }
  }

  var fontSize: Double = 0 {
    didSet {
      guard fontSize != oldValue else { return }
      attributesDirty = true
    }
  }

  var trackColor: String = "" {
    didSet {
      guard trackColor != oldValue else { return }
      colorsDirty = true
    }
  }

  var selectedColor: String = "" {
    didSet {
      guard selectedColor != oldValue else { return }
      colorsDirty = true
    }
  }

  var textColor: String = "" {
    didSet {
      guard textColor != oldValue else { return }
      attributesDirty = true
    }
  }

  var mutedColor: String = "" {
    didSet {
      guard mutedColor != oldValue else { return }
      attributesDirty = true
    }
  }

  var appearance: String = "light" {
    didSet {
      guard appearance != oldValue else { return }
      appearanceDirty = true
    }
  }

  private var labelsDirty = false
  private var selectionDirty = false
  private var sizingDirty = false
  private var colorsDirty = true
  private var attributesDirty = true
  private var appearanceDirty = true

  func setOnSelectionChange(listener: (any Callback<(Double), Void>)?) throws {
    view.onSelectionChange = listener
  }

  func afterUpdate() {
    if appearanceDirty {
      appearanceDirty = false
      view.applyAppearance(appearance)
    }
    if colorsDirty {
      colorsDirty = false
      view.applySurfaceColors(track: trackColor, selected: selectedColor)
    }
    if attributesDirty {
      attributesDirty = false
      view.applyTextAttributes(text: textColor, muted: mutedColor, fontSize: fontSize)
    }
    if labelsDirty {
      labelsDirty = false
      sizingDirty = false
      selectionDirty = false
      view.applySegments(
        labels: labels,
        selectedIndex: Int(selectedIndex.rounded()),
        apportionsByContent: apportionsSegmentWidthsByContent
      )
      return
    }
    if sizingDirty {
      sizingDirty = false
      view.applyApportionsByContent(apportionsSegmentWidthsByContent)
    }
    if selectionDirty {
      selectionDirty = false
      view.applySelection(Int(selectedIndex.rounded()), count: labels.count)
    }
  }
}

final class SegmentedControlHostView: UIView {
  private let control = UISegmentedControl()
  var onSelectionChange: (any Callback<(Double), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    addSubview(control)
    control.addTarget(self, action: #selector(selectionChanged), for: .valueChanged)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard control.frame != bounds else { return }
    UIView.performWithoutAnimation {
      control.frame = bounds
    }
  }

  func applyAppearance(_ appearance: String) {
    overrideUserInterfaceStyle = appearance == "dark" ? .dark : .light
  }

  func applySurfaceColors(track: String, selected: String) {
    control.backgroundColor = track.isEmpty ? nil : (cssColor(track) ?? .secondarySystemBackground)
    control.selectedSegmentTintColor =
      selected.isEmpty ? nil : (cssColor(selected) ?? .secondarySystemFill)
  }

  func applyTextAttributes(text: String, muted: String, fontSize: Double) {
    let selectedForeground = cssColor(text) ?? .label
    let normalForeground = cssColor(muted) ?? .secondaryLabel
    var normalAttributes: [NSAttributedString.Key: Any] = [.foregroundColor: normalForeground]
    var selectedAttributes: [NSAttributedString.Key: Any] = [.foregroundColor: selectedForeground]
    if fontSize > 0 {
      let baseSize = CGFloat(fontSize)
      let maxSize = baseSize + 3
      let metrics = UIFontMetrics(forTextStyle: .subheadline)
      normalAttributes[.font] = metrics.scaledFont(
        for: UIFont.systemFont(ofSize: baseSize, weight: .regular),
        maximumPointSize: maxSize
      )
      selectedAttributes[.font] = metrics.scaledFont(
        for: UIFont.systemFont(ofSize: baseSize, weight: .semibold),
        maximumPointSize: maxSize
      )
    }
    control.setTitleTextAttributes(normalAttributes, for: .normal)
    control.setTitleTextAttributes(selectedAttributes, for: .selected)
  }

  func applySegments(labels: [String], selectedIndex: Int, apportionsByContent: Bool) {
    UIView.performWithoutAnimation {
      control.removeAllSegments()
      for (index, label) in labels.enumerated() {
        control.insertSegment(withTitle: label, at: index, animated: false)
      }
      control.apportionsSegmentWidthsByContent = apportionsByContent
      let target = labels.indices.contains(selectedIndex)
        ? selectedIndex : UISegmentedControl.noSegment
      control.selectedSegmentIndex = target
      control.layoutIfNeeded()
    }
  }

  func applyApportionsByContent(_ apportionsByContent: Bool) {
    guard control.apportionsSegmentWidthsByContent != apportionsByContent else { return }
    UIView.performWithoutAnimation {
      control.apportionsSegmentWidthsByContent = apportionsByContent
      control.layoutIfNeeded()
    }
  }

  func applySelection(_ selectedIndex: Int, count: Int) {
    let target = (0..<count).contains(selectedIndex)
      ? selectedIndex : UISegmentedControl.noSegment
    // React echoes native selections while UIKit is still settling the glass lens.
    guard control.selectedSegmentIndex != target else { return }
    UIView.performWithoutAnimation {
      control.selectedSegmentIndex = target
      control.layoutIfNeeded()
    }
  }

  @objc private func selectionChanged() {
    onSelectionChange?.callAndForget(Double(control.selectedSegmentIndex))
  }
}
