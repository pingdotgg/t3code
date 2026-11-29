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
  private var appliedInset: CGFloat = 0
  private var appliedIndicatorInset: CGFloat = 0
  private weak var insetScrollView: UIScrollView?
  private weak var observedComposer: UIView?
  private var composerObservation: NSKeyValueObservation?
  /// apps/mobile's scroll-to-end control: a glass chevron above the composer, shown once a
  /// flipped (newest-first) list is scrolled away from its newest row. Native, so scrolling
  /// never round-trips through JS.
  private let scrollToEnd = KeyboardInsetHostView.makeScrollToEndButton()
  private var offsetObservation: NSKeyValueObservation?
  private var scrollToEndShown = false

  override init(frame: CGRect) {
    super.init(frame: frame)
    tracker.isHidden = true
    tracker.isUserInteractionEnabled = false
    tracker.translatesAutoresizingMaskIntoConstraints = false
    addSubview(tracker)
    scrollToEnd.alpha = 0
    scrollToEnd.isHidden = true
    scrollToEnd.addAction(
      UIAction { [weak self] _ in self?.scrollToNewest() }, for: .primaryActionTriggered)
    addSubview(scrollToEnd)
    addSubview(headerBlur)
    keyboardLayoutGuide.usesBottomSafeArea = false
    NSLayoutConstraint.activate([
      tracker.leadingAnchor.constraint(equalTo: leadingAnchor),
      tracker.widthAnchor.constraint(equalToConstant: 1),
      tracker.topAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),
      tracker.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      // Folding the Duo moves its rail in or out; the composer follows the new bar line.
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {
        (view: KeyboardInsetHostView, _: UITraitCollection) in view.setNeedsLayout()
      }
    }
    #endif
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // The header's height changes every frame while it minimizes; the flipped list's far end follows
  // it here, natively, so no JS re-render runs during the animation.
  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    setNeedsLayout()
  }

  private var appliedHeaderInset: CGFloat = 0

  /// A soft blur under the header for flipped lists, fading out below the bar like the soft scroll
  /// edge effect UIKit draws for an unflipped list.
  private let headerBlur: UIVisualEffectView = {
    let view = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterial))
    view.isUserInteractionEnabled = false
    view.isHidden = true
    let mask = CAGradientLayer()
    mask.colors = [UIColor.black.cgColor, UIColor.black.cgColor, UIColor.clear.cgColor]
    view.layer.mask = mask
    return view
  }()

  override func layoutSubviews() {
    super.layoutSubviews()
    // The children already sit above the home indicator, so only the keyboard beyond it counts.
    let overlap = max(0, tracker.frame.height - safeAreaInsets.bottom)
    let children = subviews.filter { $0 !== tracker && $0 !== scrollToEnd && $0 !== headerBlur }
    let fade: CGFloat = 24
    headerBlur.frame = CGRect(x: 0, y: 0, width: bounds.width, height: safeAreaInsets.top + fade)
    if let mask = headerBlur.layer.mask as? CAGradientLayer {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      mask.frame = headerBlur.bounds
      let solid = NSNumber(value: Double(safeAreaInsets.top / max(headerBlur.bounds.height, 1)))
      mask.locations = [0, solid, 1]
      CATransaction.commit()
    }
    bringSubviewToFront(headerBlur)
    let composer = children.last
    composer?.transform = CGAffineTransform(translationX: 0, y: railDrop(of: composer, overlap: overlap) - overlap)
    observeHeight(of: composer)
    let side = KeyboardInsetHostView.scrollToEndSize
    let composerTop = composer?.frame.minY ?? bounds.maxY - safeAreaInsets.bottom
    scrollToEnd.frame = CGRect(
      x: (bounds.width - side) / 2, y: composerTop - side - 10, width: side, height: side)
    bringSubviewToFront(scrollToEnd)
    // The list keeps its newest row above the composer, however tall the draft grows, while its
    // scroll indicator runs down behind the floating composer and only clears the keyboard. The
    // composer's own text view is a scroll view too, so only the other children are searched.
    applyInset(
      overlap + (composer?.bounds.height ?? 0), indicator: overlap, searching: children.dropLast())
  }

  /// How far to lower the composer so it ends level with the iPhone Duo's rail tab platter, where
  /// UIKit floats a bottom bar, like apps/mobile's useDuoBottomBarInset. Zero with the keyboard up
  /// or without the rail.
  private func railDrop(of composer: UIView?, overlap: CGFloat) -> CGFloat {
    guard let composer, overlap == 0 else { return 0 }
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      switch traitCollection.verticalBarEdge {
      case .leading, .trailing:
        let barBottom = edgeInsets(for: .bar(onEdge: UIRectEdge.bottom, extent: 48)).bottom
        // The composer's resting gap to the bottom edge, from its untransformed frame.
        let gap = bounds.height - (composer.center.y + composer.bounds.height / 2)
        return max(0, gap - barBottom)
      default:
        break
      }
    }
    #endif
    return 0
  }

  /// A growing draft resizes the composer without laying this view out, so watch its bounds.
  private func observeHeight(of composer: UIView?) {
    guard composer !== observedComposer else { return }
    observedComposer = composer
    composerObservation = composer?.layer.observe(\.bounds, options: [.old, .new]) { [weak self] _, change in
      guard change.oldValue?.height != change.newValue?.height else { return }
      self?.setNeedsLayout()
    }
  }

  private func applyInset(
    _ total: CGFloat, indicator: CGFloat, searching children: ArraySlice<UIView>
  ) {
    if insetScrollView == nil,
      let scrollView = children.lazy.compactMap({ self.firstScrollView(in: $0) }).first
    {
      insetScrollView = scrollView
      scrollView.keyboardDismissMode = .interactive
      // UIKit's automatic insets don't know the list is flipped; the screen pads it itself.
      if isFlipped(scrollView) {
        scrollView.contentInsetAdjustmentBehavior = .never
        offsetObservation = scrollView.observe(\.contentOffset) { [weak self] _, _ in
          self?.updateScrollToEnd()
        }
      }
      appliedInset = 0
      appliedIndicatorInset = 0
      appliedHeaderInset = 0
    }
    guard let scrollView = insetScrollView else { return }
    if isFlipped(scrollView) {
      // A flipped list's visual top is its content's bottom edge.
      let headerDelta = safeAreaInsets.top - appliedHeaderInset
      if headerDelta != 0 {
        appliedHeaderInset = safeAreaInsets.top
        scrollView.contentInset.bottom += headerDelta
        scrollView.verticalScrollIndicatorInsets.bottom += headerDelta
      }
    }
    // iOS 26's scroll edge effect blurs a flipped list end to end. Hiding it here, on every
    // layout, covers lists that reach the window after the screen's mount.
    // iOS 26's scroll edge effects follow the list's own edges, which the flip swaps: the top one
    // blurred the list end to end and the header never got one. headerBlur stands in for it.
    if #available(iOS 26.0, *), isFlipped(scrollView), !scrollView.topEdgeEffect.isHidden {
      scrollView.topEdgeEffect.isHidden = true
      scrollView.bottomEdgeEffect.isHidden = true
    }
    headerBlur.isHidden = !isFlipped(scrollView)
    let delta = total - appliedInset
    let indicatorDelta = indicator - appliedIndicatorInset
    guard delta != 0 || indicatorDelta != 0 else { return }
    appliedInset = total
    appliedIndicatorInset = indicator
    // A flipped (inverted) list shows its content's top edge at the visual bottom.
    let flipped = isFlipped(scrollView)
    var inset = scrollView.contentInset
    var indicators = scrollView.verticalScrollIndicatorInsets
    var offset = scrollView.contentOffset
    if flipped {
      inset.top += delta
      indicators.top += indicatorDelta
      offset.y -= delta
    } else {
      inset.bottom += delta
      indicators.bottom += indicatorDelta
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

  private static let scrollToEndSize: CGFloat = 40
  // About half a screen of history before the control appears, like apps/mobile.
  private static let scrollToEndThreshold: CGFloat = 320

  private static func makeScrollToEndButton() -> UIButton {
    var configuration: UIButton.Configuration
    if #available(iOS 26.0, *) {
      configuration = .glass()
    } else {
      configuration = .filled()
      configuration.baseBackgroundColor = .secondarySystemBackground
    }
    configuration.image = UIImage(
      systemName: "chevron.down",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
    configuration.baseForegroundColor = .label
    configuration.cornerStyle = .capsule
    let button = UIButton(configuration: configuration)
    button.accessibilityLabel = "Scroll to latest"
    return button
  }

  private func updateScrollToEnd() {
    guard let scrollView = insetScrollView else { return }
    let distance = scrollView.contentOffset.y + scrollView.adjustedContentInset.top
    let show = distance > KeyboardInsetHostView.scrollToEndThreshold
    guard show != scrollToEndShown else { return }
    scrollToEndShown = show
    if show { scrollToEnd.isHidden = false }
    UIView.animate(withDuration: show ? 0.18 : 0.12) {
      self.scrollToEnd.alpha = show ? 1 : 0
    } completion: { _ in
      if !self.scrollToEndShown { self.scrollToEnd.isHidden = true }
    }
  }

  private func scrollToNewest() {
    guard let scrollView = insetScrollView else { return }
    scrollView.setContentOffset(
      CGPoint(x: scrollView.contentOffset.x, y: -scrollView.adjustedContentInset.top), animated: true)
  }

  private func isFlipped(_ view: UIView) -> Bool {
    let top = view.convert(CGPoint(x: 0, y: 0), to: self)
    let below = view.convert(CGPoint(x: 0, y: 1), to: self)
    return below.y < top.y
  }

  private func firstScrollView(in view: UIView) -> UIScrollView? {
    if let scrollView = view as? UIScrollView { return scrollView }
    // A nested host (a ScrollPage under a screen's composer) already insets its own list.
    if view is KeyboardInsetHostView { return nil }
    for subview in view.subviews {
      if let found = firstScrollView(in: subview) { return found }
    }
    return nil
  }
}
