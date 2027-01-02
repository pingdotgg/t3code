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

  func setOwnMessages(
    messages: [OwnMessageRow], labels: OwnMessageLabels, onSelect: (any Callback<(Double), Void>)?
  ) throws {
    view.setOwnMessages(messages, labels: labels) { onSelect?.callAndForget(Double($0)) }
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
  /// Takes `scrollToEnd`'s place once the list has messages of the user's own: previous, next, the
  /// picker behind the count, and scroll to end.
  private let dock = UIVisualEffectView()
  private let previousButton = KeyboardInsetHostView.makeDockButton("arrow.up")
  private let nextButton = KeyboardInsetHostView.makeDockButton("arrow.down")
  private let positionButton = KeyboardInsetHostView.makeDockButton(nil)
  private let latestButton = KeyboardInsetHostView.makeDockButton("arrow.down.to.line")
  private var ownMessageRows: [Int] = []
  private var selectOwnMessage: ((Int) -> Void)?
  private var previousMessage: Int?
  private var nextMessage: Int?
  /// The message last jumped to, until that jump lands, so a rapid second tap advances from it.
  private var pendingMessage: Int?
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
    addSubview(scrollToEnd)
    setUpDock()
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
    let children = subviews.filter { $0 !== tracker && $0 !== scrollToEnd && $0 !== dock }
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
    let dockCenter = CGPoint(x: scrollToEndFrame.midX, y: scrollToEndFrame.midY)
    if dock.center != dockCenter { dock.center = dockCenter }
    if subviews.last !== dock {
      bringSubviewToFront(scrollToEnd)
      bringSubviewToFront(dock)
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
    updateScrollToEnd()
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
    let distance = end - scrollView.contentOffset.y
    let show = distance > KeyboardInsetHostView.scrollToEndThreshold
    if show {
      updateDock(scrollView)
    } else {
      pendingMessage = nil
    }
    guard show != scrollToEndShown else { return }
    scrollToEndShown = show
    if show { hideUnusedControls() }
    UIView.animate(withDuration: show ? 0.18 : 0.12) {
      self.fadeControls()
    } completion: { _ in
      self.hideUnusedControls()
    }
  }

  private var showsDock: Bool { scrollToEndShown && !ownMessageRows.isEmpty }
  private var showsScrollToEnd: Bool { scrollToEndShown && ownMessageRows.isEmpty }

  private func fadeControls() {
    scrollToEnd.alpha = showsScrollToEnd ? 1 : 0
    // Glass loses its material under a changing alpha, so the effect itself comes and goes.
    dock.effect = showsDock ? KeyboardInsetHostView.dockEffect : nil
    dock.contentView.alpha = showsDock ? 1 : 0
  }

  private func hideUnusedControls() {
    scrollToEnd.isHidden = !showsScrollToEnd
    dock.isHidden = !showsDock
  }

  // MARK: Message navigation

  private static let dockHeight: CGFloat = 44
  private static let dockFont = UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
  private static let dockEffect: UIVisualEffect? = {
    guard #available(iOS 26.0, *) else { return nil }
    let glass = UIGlassEffect()
    glass.isInteractive = true
    return glass
  }()

  private static func makeDockButton(_ symbolName: String?) -> UIButton {
    var configuration = UIButton.Configuration.plain()
    configuration.image = symbolName.flatMap {
      UIImage(
        systemName: $0,
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
    }
    configuration.baseForegroundColor = .label
    configuration.contentInsets = .zero
    configuration.titleLineBreakMode = .byClipping
    configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer {
      var attributes = $0
      attributes.font = KeyboardInsetHostView.dockFont
      return attributes
    }
    return UIButton(configuration: configuration)
  }

  private func setUpDock() {
    if #available(iOS 26.0, *) {
      dock.cornerConfiguration = .capsule()
    } else {
      dock.contentView.backgroundColor = .secondarySystemBackground
      dock.contentView.layer.cornerRadius = KeyboardInsetHostView.dockHeight / 2
    }
    positionButton.showsMenuAsPrimaryAction = true
    previousButton.addAction(
      UIAction { [weak self] _ in
        if let self, let previousMessage { selectOwnMessage?(previousMessage) }
      }, for: .primaryActionTriggered)
    nextButton.addAction(
      UIAction { [weak self] _ in
        if let self, let nextMessage { selectOwnMessage?(nextMessage) }
      }, for: .primaryActionTriggered)
    latestButton.addAction(
      UIAction { [weak self] _ in self?.scrollToNewest() }, for: .primaryActionTriggered)
    for button in [previousButton, nextButton, positionButton, latestButton] {
      button.preferredMenuElementOrder = .fixed
      dock.contentView.addSubview(button)
    }
    fadeControls()
    hideUnusedControls()
    addSubview(dock)
  }

  func setOwnMessages(
    _ messages: [OwnMessageRow], labels: OwnMessageLabels, onSelect: @escaping (Int) -> Void
  ) {
    let rows = messages.map { Int($0.row) }
    ownMessageRows = rows
    pendingMessage = nil
    let select: (Int) -> Void = { [weak self] index in
      guard let self else { return }
      // A menu left open across an update still selects from the messages it lists.
      if ownMessageRows == rows { pendingMessage = index }
      // A fling would carry the list on past the message.
      if let list = insetScrollView { list.setContentOffset(list.contentOffset, animated: false) }
      onSelect(index)
      updateScrollToEnd()
    }
    selectOwnMessage = select
    let menu = UIMenu(
      title: labels.list,
      children: messages.enumerated().map { index, message in
        UIAction(title: message.title) { _ in select(index) }
      })
    for button in [previousButton, nextButton, positionButton] { button.menu = menu }
    previousButton.accessibilityLabel = labels.previous
    nextButton.accessibilityLabel = labels.next
    positionButton.accessibilityLabel = labels.list
    latestButton.accessibilityLabel = labels.end
    // Holds the widest count, so the arrows stay under the finger while it changes.
    let widest = "\(rows.count)/\(rows.count)" as NSString
    let count = widest.size(withAttributes: [.font: KeyboardInsetHostView.dockFont]).width
    let side = KeyboardInsetHostView.dockHeight
    var x: CGFloat = 0
    for button in [previousButton, nextButton, positionButton, latestButton] {
      let width = button === positionButton ? max(side, ceil(count) + 16) : side
      button.frame = CGRect(x: x, y: 0, width: width, height: side)
      x += width
    }
    dock.bounds.size = CGSize(width: x, height: side)
    fadeControls()
    hideUnusedControls()
    setNeedsLayout()
  }

  /// Finds where the reader is among their messages. Runs on every scroll frame, so it only writes
  /// what changed.
  private func updateDock(_ scrollView: UIScrollView) {
    guard let list = scrollView as? UICollectionView, !ownMessageRows.isEmpty else { return }
    func top(_ message: Int) -> CGFloat {
      let indexPath = IndexPath(item: ownMessageRows[message], section: 0)
      return list.layoutAttributesForItem(at: indexPath)?.frame.minY ?? .greatestFiniteMagnitude
    }
    // A jump lands a message just under the list's top padding, hence the wider lower bound.
    let readingTop = list.contentOffset.y + list.adjustedContentInset.top
    let landing = (readingTop - 8)...(readingTop + 20)
    if let pending = pendingMessage, list.isDragging || landing.contains(top(pending)) {
      pendingMessage = nil
    }
    let current: Int
    if let pending = pendingMessage {
      current = pending + 1
      previousMessage = pending - 1
      nextMessage = pending + 1
    } else {
      var reached = 0
      var end = ownMessageRows.count
      while reached < end {
        let middle = (reached + end) / 2
        if top(middle) <= landing.upperBound { reached = middle + 1 } else { end = middle }
      }
      let isAtTop = reached > 0 && landing.contains(top(reached - 1))
      current = max(1, reached)
      previousMessage = reached - (isAtTop ? 2 : 1)
      nextMessage = reached
    }
    previousMessage = previousMessage.flatMap { $0 >= 0 ? $0 : nil }
    nextMessage = nextMessage.flatMap { $0 < ownMessageRows.count ? $0 : nil }
    if previousButton.isEnabled != (previousMessage != nil) { previousButton.isEnabled.toggle() }
    if nextButton.isEnabled != (nextMessage != nil) { nextButton.isEnabled.toggle() }
    let position = "\(current)/\(ownMessageRows.count)"
    if positionButton.configuration?.title != position {
      positionButton.configuration?.title = position
      positionButton.accessibilityValue = position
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
