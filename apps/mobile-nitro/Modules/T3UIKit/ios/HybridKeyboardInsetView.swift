internal import NitroModules
internal import ReactNitroRenderer
internal import UIKit

final class HybridKeyboardInsetView: HybridKeyboardInsetViewSpec {
  typealias AllowedChildrenType = any View

  let view = KeyboardInsetHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []
}

/// Follows `keyboardLayoutGuide` through a hidden tracker view. UIKit lays the tracker out inside the
/// keyboard's own animation block, and frame by frame during interactive dismissal, so whatever
/// `layoutSubviews` changes moves with the keyboard.
final class KeyboardInsetHostView: UIView {
  private let tracker = UIView()
  private var appliedOverlap: CGFloat = 0
  private weak var insetScrollView: UIScrollView?

  override init(frame: CGRect) {
    super.init(frame: frame)
    tracker.isHidden = true
    tracker.isUserInteractionEnabled = false
    tracker.translatesAutoresizingMaskIntoConstraints = false
    addSubview(tracker)
    keyboardLayoutGuide.usesBottomSafeArea = false
    NSLayoutConstraint.activate([
      tracker.leadingAnchor.constraint(equalTo: leadingAnchor),
      tracker.widthAnchor.constraint(equalToConstant: 1),
      tracker.topAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),
      tracker.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    // The children already sit above the home indicator, so only the keyboard beyond it counts.
    let overlap = max(0, tracker.frame.height - safeAreaInsets.bottom)
    let children = subviews.filter { $0 !== tracker }
    children.last?.transform = CGAffineTransform(translationX: 0, y: -overlap)
    // The composer's own text view is a scroll view too, so only the other children are searched.
    applyInset(overlap, searching: children.dropLast())
  }

  private func applyInset(_ overlap: CGFloat, searching children: ArraySlice<UIView>) {
    if insetScrollView == nil,
      let scrollView = children.lazy.compactMap({ self.firstScrollView(in: $0) }).first
    {
      insetScrollView = scrollView
      scrollView.keyboardDismissMode = .interactive
      appliedOverlap = 0
    }
    guard let scrollView = insetScrollView else { return }
    let delta = overlap - appliedOverlap
    guard delta != 0 else { return }
    appliedOverlap = overlap
    // A flipped (inverted) list shows its content's top edge at the visual bottom.
    let flipped = isFlipped(scrollView)
    var inset = scrollView.contentInset
    var indicators = scrollView.verticalScrollIndicatorInsets
    var offset = scrollView.contentOffset
    if flipped {
      inset.top += delta
      indicators.top += delta
      offset.y -= delta
    } else {
      inset.bottom += delta
      indicators.bottom += delta
      offset.y += delta
    }
    scrollView.contentInset = inset
    scrollView.verticalScrollIndicatorInsets = indicators
    // Keep the content glued to the keyboard, within the scrollable range.
    let minY = -scrollView.adjustedContentInset.top
    let maxY = max(
      minY,
      scrollView.contentSize.height + scrollView.adjustedContentInset.bottom - scrollView.bounds.height)
    offset.y = min(max(offset.y, minY), maxY)
    scrollView.contentOffset = offset
  }

  private func isFlipped(_ view: UIView) -> Bool {
    let top = view.convert(CGPoint(x: 0, y: 0), to: self)
    let below = view.convert(CGPoint(x: 0, y: 1), to: self)
    return below.y < top.y
  }

  private func firstScrollView(in view: UIView) -> UIScrollView? {
    if let scrollView = view as? UIScrollView { return scrollView }
    for subview in view.subviews {
      if let found = firstScrollView(in: subview) { return found }
    }
    return nil
  }
}
