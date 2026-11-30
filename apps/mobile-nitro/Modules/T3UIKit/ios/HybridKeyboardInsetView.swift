internal import NitroModules
internal import ReactNitroRenderer
internal import UIKit

final class HybridKeyboardInsetView: HybridKeyboardInsetViewSpec {
  typealias AllowedChildrenType = any View

  let view = KeyboardInsetHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var anchorsToEnd: Bool = false {
    didSet { view.anchorsToEnd = anchorsToEnd }
  }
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
  /// apps/mobile's scroll-to-end control: a glass chevron above the composer, shown once a chat
  /// list is scrolled away from its newest row. Native, so scrolling never round-trips through JS.
  private let scrollToEnd = KeyboardInsetHostView.makeScrollToEndButton()
  private var offsetObservation: NSKeyValueObservation?
  private var scrollToEndShown = false

  var anchorsToEnd = false {
    didSet { applyAnchoring() }
  }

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

  override func layoutSubviews() {
    super.layoutSubviews()
    // The children already sit above the home indicator, so only the keyboard beyond it counts.
    let overlap = max(0, tracker.frame.height - safeAreaInsets.bottom)
    let children = subviews.filter { $0 !== tracker && $0 !== scrollToEnd }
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

  private func applyAnchoring() {
    guard let scrollView = insetScrollView else { return }
    (scrollView as? EndAnchoredList)?.anchorsToEnd = anchorsToEnd
    if anchorsToEnd { applyEdgeEffect(to: scrollView) }
    if anchorsToEnd, offsetObservation == nil {
      offsetObservation = scrollView.observe(\.contentOffset) { [weak self] _, _ in
        self?.updateScrollToEnd()
      }
    } else if !anchorsToEnd {
      offsetObservation = nil
    }
  }

  /// UIKit's scroll-edge material samples the scroll view's own surface; over a clear list it falls
  /// back to a hard band. iOS 27's soft style is a local overlay, so it keeps the automatic one.
  private func applyEdgeEffect(to scrollView: UIScrollView) {
    if scrollView.backgroundColor == nil || scrollView.backgroundColor == .clear {
      var ancestor = scrollView.superview
      while let view = ancestor, view.backgroundColor == nil || view.backgroundColor == .clear {
        ancestor = view.superview
      }
      scrollView.backgroundColor = ancestor?.backgroundColor ?? .systemBackground
    }
    if #available(iOS 27.0, *) {
      scrollView.topEdgeEffect.style = .automatic
    } else if #available(iOS 26.0, *) {
      scrollView.topEdgeEffect.style = .soft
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
      appliedInset = 0
      appliedIndicatorInset = 0
      applyAnchoring()
    }
    guard let scrollView = insetScrollView else { return }
    let delta = total - appliedInset
    let indicatorDelta = indicator - appliedIndicatorInset
    guard delta != 0 || indicatorDelta != 0 else { return }
    appliedInset = total
    appliedIndicatorInset = indicator
    let pinned = (scrollView as? EndAnchoredList)?.isPinnedToEnd ?? false
    scrollView.contentInset.bottom += delta
    scrollView.verticalScrollIndicatorInsets.bottom += indicatorDelta
    // A chat list pinned to its end keeps it in view itself as the inset changes.
    if pinned { return }
    // Keep the content glued to the keyboard, within the scrollable range.
    let minY = -scrollView.adjustedContentInset.top
    let maxY = max(
      minY,
      scrollView.contentSize.height + scrollView.adjustedContentInset.bottom - scrollView.bounds.height)
    scrollView.contentOffset.y = min(max(scrollView.contentOffset.y + delta, minY), maxY)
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
    guard anchorsToEnd, let scrollView = insetScrollView else { return }
    let end = scrollView.contentSize.height + scrollView.adjustedContentInset.bottom - scrollView.bounds.height
    let show = end - scrollView.contentOffset.y > KeyboardInsetHostView.scrollToEndThreshold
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
    (insetScrollView as? EndAnchoredList)?.scrollToEnd(animated: true)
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
