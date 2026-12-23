internal import NitroModules
internal import NitroUIRenderer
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

  func setPromptRows(indices: [Double], titles: [String], previous: String, next: String,
                     onSelect: (any Callback<(Double), Void>)?) throws {
    view.setPromptRows(indices.map { Int($0) }, titles, previous, next, onSelect)
  }

  var contentRise: Double = 0 {
    didSet { view.contentRise = CGFloat(contentRise) }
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
  private var composerBoundsObservation: NSKeyValueObservation?
  private var composerPositionObservation: NSKeyValueObservation?
  /// apps/mobile's scroll-to-end control: a glass chevron above the composer, shown once a chat
  /// list is scrolled away from its newest row. Native, so scrolling never round-trips through JS.
  private let scrollToEnd = KeyboardInsetHostView.makeScrollToEndButton()
  private var offsetObservation: NSKeyValueObservation?
  private var scrollToEndShown = false
  private let promptButtons = UIStackView()
  private var promptRows: [Int] = []
  private var previousPrompt: Int?
  private var nextPrompt: Int?

  func setPromptRows(_ indices: [Int], _ titles: [String], _ previous: String, _ next: String,
                     _ onSelect: (any Callback<(Double), Void>)?) {
    promptRows = indices
    for button in promptButtons.arrangedSubviews { button.removeFromSuperview() }
    promptButtons.isHidden = true
    guard !indices.isEmpty, let onSelect else { return }
    for up in [true, false] {
      let button = Self.makeScrollToEndButton()
      button.accessibilityLabel = up ? previous : next
      button.configuration?.image = UIImage(systemName: up ? "arrow.up" : "arrow.down")
      button.addAction(UIAction { [weak self] _ in
        guard let index = up ? self?.previousPrompt : self?.nextPrompt else { return }
        onSelect.callAndForget(Double(index))
      }, for: .touchUpInside)
      button.menu = UIMenu(children: [UIDeferredMenuElement { completion in
        completion(titles.enumerated().map { index, title in
          UIAction(title: title) { _ in onSelect.callAndForget(Double(index)) }
        })
      }])
      promptButtons.addArrangedSubview(button)
    }
    setNeedsLayout()
  }

  private func updatePromptTargets() {
    guard !promptRows.isEmpty, let list = insetScrollView as? UICollectionView else { return }
    let top = list.contentOffset.y + list.adjustedContentInset.top
    guard let row = list.indexPathsForVisibleItems.filter({
      (list.layoutAttributesForItem(at: $0)?.frame.maxY ?? 0) > top
    }).min(), let frame = list.layoutAttributesForItem(at: row)?.frame else { return }
    previousPrompt = promptRows.lastIndex { $0 < row.item || ($0 == row.item && frame.minY < top - 4) }
    nextPrompt = list.contentOffset.y + list.bounds.height >= list.contentSize.height + list.adjustedContentInset.bottom - 2 ? nil : promptRows.firstIndex { $0 > row.item || ($0 == row.item && frame.minY > top + 12) }
    promptButtons.isHidden = previousPrompt == nil && nextPrompt == nil
    (promptButtons.arrangedSubviews.first as? UIButton)?.isEnabled = previousPrompt != nil
    (promptButtons.arrangedSubviews.last as? UIButton)?.isEnabled = nextPrompt != nil
  }
  /// The list painted with an ancestor's color so a theme change can repaint it.
  private weak var edgeFilledScrollView: UIScrollView?

  override var backgroundColor: UIColor? {
    didSet {
      if let scrollView = edgeFilledScrollView, scrollView === insetScrollView {
        updateListBackground(scrollView)
      }
    }
  }

  var anchorsToEnd = false {
    didSet { applyAnchoring() }
  }

  var contentRise: CGFloat = 0 {
    didSet { if contentRise != oldValue { setNeedsLayout() } }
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
    promptButtons.axis = .vertical
    promptButtons.distribution = .fillEqually
    promptButtons.isHidden = true
    addSubview(promptButtons)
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

  private var lastSafeAreaLeft: CGFloat = -1
  private var lastSafeAreaRight: CGFloat = -1
  private var lastBottomSafeArea: CGFloat = -1

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    // On iOS 27 (Duo), navigation bar minimization animates top safe area every scroll frame;
    // react only to bottom/left/right changes (composer, sidebar, and Duo rail).
    guard
      safeAreaInsets.bottom != lastBottomSafeArea
        || safeAreaInsets.left != lastSafeAreaLeft
        || safeAreaInsets.right != lastSafeAreaRight
    else { return }
    lastSafeAreaLeft = safeAreaInsets.left
    lastSafeAreaRight = safeAreaInsets.right
    lastBottomSafeArea = safeAreaInsets.bottom
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    lastSafeAreaLeft = safeAreaInsets.left
    lastSafeAreaRight = safeAreaInsets.right
    lastBottomSafeArea = safeAreaInsets.bottom
    // The children already sit above the home indicator, so only the keyboard beyond it counts.
    let overlap = max(0, tracker.frame.height - safeAreaInsets.bottom)
    let children = subviews.filter { $0 !== tracker && $0 !== scrollToEnd && $0 !== promptButtons }
    let composer = children.last
    let targetTransform = CGAffineTransform(
      translationX: 0, y: railDrop(of: composer, overlap: overlap) - overlap)
    if let composer, composer.transform != targetTransform {
      composer.transform = targetTransform
    }
    // The composer's frame includes its transform, so this follows the keyboard and a growing draft.
    let rise = max(0, bounds.height - (composer?.frame.minY ?? bounds.height)) * contentRise
    let contentTransform = CGAffineTransform(translationX: 0, y: -rise)
    for child in children.dropLast() where child.transform != contentTransform {
      child.transform = contentTransform
    }
    let composerChanged = composer !== observedComposer
    observeComposer(composer)
    if composerChanged {
      disableNestedScrollInsets(in: composer)
    }
    let side = KeyboardInsetHostView.scrollToEndSize
    let composerTop = composer?.frame.minY ?? bounds.maxY - safeAreaInsets.bottom
    let safeLeft = safeAreaInsets.left
    let safeWidth = max(0, bounds.width - safeLeft - safeAreaInsets.right)
    let scrollToEndFrame = CGRect(
      x: safeLeft + (safeWidth - side) / 2, y: composerTop - side - 10, width: side, height: side)
    if scrollToEnd.frame != scrollToEndFrame {
      scrollToEnd.frame = scrollToEndFrame
    }
    promptButtons.frame = CGRect(x: safeLeft + safeWidth - 56, y: composerTop - 98, width: 44, height: 88)
    if subviews.last !== scrollToEnd {
      bringSubviewToFront(promptButtons)
      bringSubviewToFront(scrollToEnd)
    }
    // Measure exact coverage from the composer's actual top edge (including its bottom margin,
    // any Duo railDrop, and keyboard overlap) above the scroll view's automatic bottom safe area.
    let totalInset: CGFloat
    if let composer,
      composer.bounds.height > 0,
      composer.bounds.height < bounds.height * 0.9,
      composer.center.y + composer.bounds.height / 2 > bounds.height * 0.5
    {
      totalInset = max(overlap, bounds.height - composer.frame.minY - safeAreaInsets.bottom)
    } else {
      totalInset = overlap
    }
    // The list keeps its newest row above the composer, however tall the draft grows, while its
    // scroll indicator runs down behind the floating composer and only clears the keyboard. The
    // composer's own text view is a scroll view too, so only the other children are searched.
    applyInset(totalInset, indicator: overlap, searching: children.dropLast())
    updatePromptTargets()
  }

  /// How far to lower the composer so it ends level with the iPhone Duo's rail tab platter, where
  /// UIKit floats a bottom bar, like apps/mobile's useDuoBottomBarInset. Zero with the keyboard up
  /// or without the rail.
  private func railDrop(of composer: UIView?, overlap: CGFloat) -> CGFloat {
    guard let composer, overlap == 0, let rail = BottomChrome.railLine(in: self) else { return 0 }
    // The composer's resting gap to the bottom edge, from its untransformed frame.
    let gap = bounds.height - (composer.center.y + composer.bounds.height / 2)
    return max(0, gap - rail)
  }

  /// A growing draft or safe-area change resizes/moves the composer without laying this view out.
  private func observeComposer(_ composer: UIView?) {
    guard composer !== observedComposer else { return }
    observedComposer = composer
    composerBoundsObservation = composer?.layer.observe(\.bounds, options: [.old, .new]) { [weak self] _, change in
      guard change.oldValue?.height != change.newValue?.height else { return }
      self?.setNeedsLayout()
    }
    composerPositionObservation = composer?.layer.observe(\.position, options: [.old, .new]) { [weak self] _, change in
      guard change.oldValue?.y != change.newValue?.y else { return }
      self?.setNeedsLayout()
    }
  }

  /// Floating scroll views inside the composer (attachment strip, command menu, usage limits) must
  /// not pick up screen safe-area insets from UIKit.
  private func disableNestedScrollInsets(in view: UIView?) {
    guard let view else { return }
    for subview in view.subviews {
      if let scrollView = subview as? UIScrollView, !(scrollView is UITextView) {
        if scrollView.contentInsetAdjustmentBehavior != .never {
          scrollView.contentInsetAdjustmentBehavior = .never
        }
      }
      disableNestedScrollInsets(in: subview)
    }
  }

  private func applyAnchoring() {
    guard let scrollView = insetScrollView else { return }
    (scrollView as? EndAnchoredList)?.anchorsToEnd = anchorsToEnd
    if anchorsToEnd { updateListBackground(scrollView) }
    if anchorsToEnd, offsetObservation == nil {
      offsetObservation = scrollView.observe(\.contentOffset) { [weak self] _, _ in
        self?.updateScrollToEnd()
      }
    } else if !anchorsToEnd {
      offsetObservation = nil
    }
  }

  /// UIKit's scroll-edge material samples the scroll view's own surface; over a clear list it falls
  /// back to a hard band.
  private func updateListBackground(_ scrollView: UIScrollView) {
    if edgeFilledScrollView === scrollView || scrollView.backgroundColor == nil
      || scrollView.backgroundColor == .clear
    {
      var ancestor = scrollView.superview
      while let view = ancestor, view.backgroundColor == nil || view.backgroundColor == .clear {
        ancestor = view.superview
      }
      scrollView.backgroundColor = ancestor?.backgroundColor ?? .systemBackground
      edgeFilledScrollView = scrollView
    }
  }

  private func applyInset(
    _ total: CGFloat, indicator: CGFloat, searching children: ArraySlice<UIView>
  ) {
    if insetScrollView == nil || insetScrollView?.isDescendant(of: self) != true {
      insetScrollView?.panGestureRecognizer.removeTarget(self, action: #selector(listPanned(_:)))
      insetScrollView = nil
      offsetObservation = nil
      if let scrollView = children.lazy.compactMap({ self.firstScrollView(in: $0) }).first {
        insetScrollView = scrollView
        scrollView.keyboardDismissMode = .interactive
        scrollView.panGestureRecognizer.addTarget(self, action: #selector(listPanned(_:)))
        appliedInset = 0
        appliedIndicatorInset = 0
        applyAnchoring()
      }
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
    let minY = -scrollView.adjustedContentInset.top
    let maxY = max(
      minY,
      scrollView.contentSize.height + scrollView.adjustedContentInset.bottom - scrollView.bounds.height)
    if anchorsToEnd {
      // Keep scrolled-up chat history glued to the composer/keyboard, within the scrollable range.
      scrollView.contentOffset.y = min(max(scrollView.contentOffset.y + delta, minY), maxY)
    } else if scrollView.contentOffset.y > maxY {
      // Non-chat lists (forms, issue detail) let UIKit scroll focused inputs into view; only clamp
      // if shrinking the inset leaves the offset past the new end.
      scrollView.contentOffset.y = maxY
    }
  }

  // Interactive dismissal starts only once the finger reaches the keyboard, below the floating
  // composer, so a drag toward older messages in a chat dismisses it outright, like apps/mobile.
  private static let keyboardDismissDragDistance: CGFloat = 16
  private var dismissesKeyboardOnDrag = false

  @objc private func listPanned(_ pan: UIPanGestureRecognizer) {
    switch pan.state {
    case .began:
      dismissesKeyboardOnDrag =
        anchorsToEnd && tracker.frame.height - safeAreaInsets.bottom > 0
    case .changed:
      guard dismissesKeyboardOnDrag,
        pan.translation(in: self).y > KeyboardInsetHostView.keyboardDismissDragDistance
      else { return }
      dismissesKeyboardOnDrag = false
      window?.endEditing(true)
    default:
      dismissesKeyboardOnDrag = false
    }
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
    updatePromptTargets()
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
