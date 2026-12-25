internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridSwipeActionsView: HybridSwipeActionsViewSpec {
  typealias AllowedChildrenType = any View

  let view = SwipeActionsHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var actions: [SwipeAction] = [] {
    didSet { view.actions = actions }
  }

  var hasActions: Bool = false {
    didSet { view.hasActions = hasActions }
  }

  var compact: Bool = false {
    didSet { view.compact = compact }
  }

  var actionsBackground: String = "" {
    didSet { view.actionsBackground = cssColor(actionsBackground) }
  }

  var labelColor: String = "" {
    didSet { view.labelColor = cssColor(labelColor) ?? .secondaryLabel }
  }

  var resetKey: String = "" {
    didSet { if resetKey != oldValue { view.reset() } }
  }

  func close() throws {
    view.close()
  }

  func setActionProvider(provider: (any Callback<(), [SwipeAction]>)?) throws {
    view.actionProvider = provider
  }

  func setOnAction(listener: (any Callback<(String), Void>)?) throws {
    view.onAction = listener
  }
}

private enum Metrics {
  static let slotWidth: CGFloat = 58
  static let circle: CGFloat = 36
  static let icon: CGFloat = 15
  static let compactCircle: CGFloat = 28
  static let minCircle: CGFloat = 22
  static let compactIcon: CGFloat = 13
  static let verticalInset: CGFloat = 1
  static let labelHeight: CGFloat = 14
  static let minLabelHeight: CGFloat = 12
  static let labelOffset: CGFloat = 2
}

/// apps/mobile's thread row swipe (thread-swipe-actions.tsx). The React children are this view's
/// subviews and slide left by a transform; the actions sit behind them at the trailing edge.
final class SwipeActionsHostView: UIView, UIGestureRecognizerDelegate {
  private static weak var openRow: SwipeActionsHostView?

  var actions: [SwipeAction] = [] {
    didSet {
      // Rows re-render often with the same actions; rebuilding their buttons costs a frame.
      guard actions != oldValue else { return }
      updatePanEnabled()
      buttonsNeedUpdating = true
      accessibilityActionsDirty = true
      if actions.isEmpty {
        rebuildButtons()
        reset()
      }
      if reveal > 0 { setNeedsLayout() }
    }
  }
  var hasActions = false {
    didSet {
      guard hasActions != oldValue else { return }
      updatePanEnabled()
      if !hasActions {
        actions = []
      }
    }
  }
  var actionProvider: (any Callback<(), [SwipeAction]>)? {
    didSet {
      actionsStale = true
      accessibilityActionsDirty = true
      updatePanEnabled()
    }
  }
  var compact = false {
    didSet {
      guard compact != oldValue else { return }
      if reveal > 0 { setNeedsLayout() }
    }
  }
  var actionsBackground: UIColor? { didSet { actionsView.backgroundColor = actionsBackground } }
  var labelColor: UIColor = .secondaryLabel {
    didSet { for button in buttons { button.label.textColor = labelColor } }
  }
  var onAction: (any Callback<(String), Void>)?

  private let actionsView = UIView()
  /// Covers the content while open, so a tap closes the row instead of reaching the row's own tap.
  private let cover = UIView()
  private var buttons: [SwipeActionButton] = []
  private var buttonsNeedUpdating = false
  private var actionsStale = false
  private var resolvedMinute: Int?
  private var accessibilityActionsDirty = false
  private var cachedAccessibilityActions: [UIAccessibilityCustomAction]?
  private lazy var pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
  private let haptics = UIImpactFeedbackGenerator(style: .medium)
  /// How far the content is moved left.
  private var reveal: CGFloat = 0 {
    didSet {
      if (oldValue > 0) != (reveal > 0) { updateScrollPan() }
    }
  }
  private var panStartReveal: CGFloat = 0
  private var armed = false
  /// A full swipe slid the content out; it stays out until `reset()` or `close()`.
  private var dismissed = false {
    didSet {
      if dismissed != oldValue { updateScrollPan() }
    }
  }
  private var animator: UIViewPropertyAnimator?
  private weak var scrollPan: UIPanGestureRecognizer?
  /// The rows below closing up after a full swipe; it outlives this view's reuse for another row.
  private weak var gapClose: SwipeGapClose?

  private var actionsWidth: CGFloat { Metrics.slotWidth * CGFloat(actions.count) }
  private var fullSwipeThreshold: CGFloat {
    max(actionsWidth + 44, bounds.width * 0.58)
  }
  private var contentViews: [UIView] {
    subviews.filter { $0 !== actionsView && $0 !== cover }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    insertSubview(actionsView, at: 0)
    cover.isHidden = true
    cover.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(coverTapped)))
    addSubview(cover)
    pan.delegate = self
    pan.isEnabled = false
    addGestureRecognizer(pan)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let active = reveal > 0 || dismissed
    if clipsToBounds != active { clipsToBounds = active }
    if active {
      if subviews.first !== actionsView { sendSubviewToBack(actionsView) }
      if subviews.last !== cover { bringSubviewToFront(cover) }
    }
    apply()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil, Self.openRow === self { Self.openRow = nil }
    updateScrollPan()
  }

  private func updateScrollPan() {
    scrollPan?.removeTarget(self, action: #selector(scrollDragged(_:)))
    scrollPan = nil
    // Only a revealed row needs to observe vertical dragging. Closed cells would
    // otherwise all receive each update from the list's pan recognizer.
    guard window != nil, reveal > 0, !dismissed else { return }
    var ancestor = superview
    while let view = ancestor, !(view is UIScrollView) { ancestor = view.superview }
    if let scrollView = ancestor as? UIScrollView {
      scrollView.panGestureRecognizer.addTarget(self, action: #selector(scrollDragged(_:)))
      scrollPan = scrollView.panGestureRecognizer
    }
  }

  // MARK: Public

  private func updatePanEnabled() {
    pan.isEnabled = actionProvider != nil ? hasActions : !actions.isEmpty
  }

  /// Time-based entries (snooze times) stay current: a closed row asks again on a new swipe
  /// (`force`) or once the minute changes; an open or settling tray keeps the actions it shows.
  private func resolveLazyActions(force: Bool = false) {
    let minute = Int(Date().timeIntervalSince1970 / 60)
    if reveal == 0, animator == nil, !dismissed, force || minute != resolvedMinute {
      actionsStale = true
    }
    guard let actionProvider, actionsStale else { return }
    actionsStale = false
    resolvedMinute = minute
    let next = (try? actionProvider.callSync(())) ?? []
    if next != actions {
      actions = next
    }
  }

  /// Snaps closed with no animation: a recycled cell now shows another item.
  func reset() {
    // The rows below keep closing up: this cell now shows another item.
    gapClose = nil
    actionsStale = true
    accessibilityActionsDirty = true
    guard reveal != 0 || dismissed || animator != nil else { return }
    animator?.stopAnimation(true)
    animator = nil
    dismissed = false
    armed = false
    reveal = 0
    actionsView.alpha = 1
    if Self.openRow === self { Self.openRow = nil }
    apply()
  }

  func close() {
    // A row whose action failed comes back: the rows below make room for it again.
    gapClose?.reopen()
    gapClose = nil
    guard reveal != 0 || dismissed else { return }
    if Self.openRow === self { Self.openRow = nil }
    dismissed = false
    actionsView.alpha = 1
    settle(to: 0, velocity: 0)
  }

  // MARK: Layout

  private func apply() {
    let active = reveal > 0 || dismissed
    if clipsToBounds != active { clipsToBounds = active }
    if !active {
      if !actionsView.isHidden { actionsView.isHidden = true }
      if !cover.isHidden { cover.isHidden = true }
      for view in contentViews where view.transform != .identity {
        view.transform = .identity
      }
      return
    }
    if actionsView.isHidden { actionsView.isHidden = false }
    if subviews.first !== actionsView { sendSubviewToBack(actionsView) }
    if subviews.last !== cover { bringSubviewToFront(cover) }
    // Cell recycling updates swipe actions while the buttons are still offscreen.
    if reveal > 0, buttonsNeedUpdating { rebuildButtons() }
    let height = bounds.height
    let width = actionsWidth
    actionsView.bounds = CGRect(x: 0, y: 0, width: width, height: height)
    actionsView.center = CGPoint(x: bounds.width - width / 2, y: height / 2)
    // Slides in glued to the content's trailing edge, then stays pinned while the pill stretches.
    actionsView.transform = CGAffineTransform(translationX: max(width - reveal, 0), y: 0)
    for view in contentViews { view.transform = CGAffineTransform(translationX: -reveal, y: 0) }
    cover.isHidden = false
    cover.frame = CGRect(x: 0, y: 0, width: max(bounds.width - reveal, 0), height: height)
    layoutButtons(height: height)
  }

  private func layoutButtons(height: CGFloat) {
    let width = actionsWidth
    let threshold = fullSwipeThreshold
    let isCompact = compact || height < Metrics.circle + Metrics.labelOffset * 2 + Metrics.labelHeight
    let circle: CGFloat
    let iconSize: CGFloat
    let showsLabel: Bool
    let labelHeight: CGFloat
    if !isCompact {
      circle = Metrics.circle
      iconSize = Metrics.icon
      showsLabel = true
      labelHeight = Metrics.labelHeight
    } else {
      // The swipe host clips to the row while open, so tighten the label, then shrink the circle,
      // then drop the label when both cannot fit inside the row.
      let available = max(height - Metrics.verticalInset * 2, 0)
      let fontLineHeight = ceil(buttons.first?.label.font?.lineHeight ?? Metrics.minLabelHeight)
      let minLabel = min(Metrics.labelHeight, max(Metrics.minLabelHeight, fontLineHeight))
      let fittedLabel = min(Metrics.labelHeight, max(minLabel, available - Metrics.compactCircle))
      let circleRoom = available - fittedLabel
      if circleRoom >= Metrics.minCircle {
        circle = min(Metrics.compactCircle, floor(circleRoom))
        showsLabel = true
        labelHeight = fittedLabel
      } else {
        circle = min(Metrics.compactCircle, floor(available))
        showsLabel = false
        labelHeight = 0
      }
      iconSize = max((circle * (Metrics.compactIcon / Metrics.compactCircle)).rounded(), 1)
    }
    let stackHeight = circle + (showsLabel ? labelHeight : 0)
    let circleTop = max(((height - stackHeight) / 2).rounded(), 0)
    let stretch = max(reveal - width, 0)
    let fullProgress = progress(reveal, from: width, to: threshold + 20)
    let armedProgress = progress(reveal, from: threshold, to: threshold + 20)
    let single = buttons.count == 1
    for (index, button) in buttons.enumerated() {
      let primary = index == 0
      let entry =
        primary && !single
        ? progress(reveal, from: Metrics.slotWidth * 0.55, to: width * 0.85)
        : progress(reveal, from: 8, to: Metrics.slotWidth * 0.72)
      button.transform = .identity
      button.frame = CGRect(
        x: Metrics.slotWidth * CGFloat(index), y: 0, width: Metrics.slotWidth, height: height)
      button.alpha = primary ? entry : entry * (1 - fullProgress)
      let scale = 0.78 + 0.22 * entry
      button.transform = CGAffineTransform(
        translationX: 22 * (1 - entry) - (primary ? 0 : stretch), y: 0
      ).scaledBy(x: scale, y: scale)

      let circleLeft = (Metrics.slotWidth - circle) / 2
      let pillStretch = primary ? stretch : 0
      button.pill.frame = CGRect(
        x: circleLeft - pillStretch, y: circleTop, width: circle + pillStretch, height: circle)
      button.pill.layer.cornerRadius = circle / 2
      button.icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(
        pointSize: iconSize, weight: .semibold)
      button.icon.frame = CGRect(
        x: circleLeft - pillStretch * (0.5 + armedProgress * 0.5), y: circleTop,
        width: circle, height: circle)
      button.label.isHidden = !showsLabel
      button.label.frame = CGRect(
        x: -pillStretch * 0.5, y: circleTop + circle + (isCompact ? 0 : Metrics.labelOffset),
        width: Metrics.slotWidth, height: labelHeight)
      button.label.alpha =
        primary
        ? 1 - progress(reveal, from: threshold - 24, to: threshold)
        : 1 - progress(stretch, from: 0, to: Metrics.slotWidth - circle)
    }
    if let primary = buttons.first { actionsView.bringSubviewToFront(primary) }
  }

  private func progress(_ value: CGFloat, from start: CGFloat, to end: CGFloat) -> CGFloat {
    guard end > start else { return value >= end ? 1 : 0 }
    return min(max((value - start) / (end - start), 0), 1)
  }

  private func rebuildButtons() {
    buttonsNeedUpdating = false
    for button in buttons { button.removeFromSuperview() }
    buttons = actions.map { action in
      let button = SwipeActionButton(action: action, labelColor: labelColor)
      if action.menu.isEmpty {
        button.addAction(
          UIAction { [weak self] _ in
            self?.onAction?.callAndForget(action.id)
            self?.close()
          }, for: .primaryActionTriggered)
      } else {
        button.showsMenuAsPrimaryAction = true
        button.menu = UIMenu(
          title: action.menuTitle,
          children: menuElements(action.menu) { [weak self] id in
            self?.onAction?.callAndForget(id)
            self?.close()
          })
      }
      actionsView.addSubview(button)
      return button
    }
  }

  override var accessibilityCustomActions: [UIAccessibilityCustomAction]? {
    get {
      resolveLazyActions()
      if accessibilityActionsDirty || cachedAccessibilityActions == nil {
        accessibilityActionsDirty = false
        cachedAccessibilityActions = buildAccessibilityActions()
      }
      return cachedAccessibilityActions
    }
    set {
      cachedAccessibilityActions = newValue
      accessibilityActionsDirty = false
    }
  }

  private func buildAccessibilityActions() -> [UIAccessibilityCustomAction] {
    actions.flatMap { action -> [UIAccessibilityCustomAction] in
      guard !action.menu.isEmpty else {
        return [customAction(action.accessibilityLabel, id: action.id)]
      }
      let parents = Set(action.menu.map(\.parent))
      return action.menu.filter { !parents.contains($0.id) && !$0.disabled }.map { item in
        customAction("\(action.accessibilityLabel), \(item.title)", id: item.id)
      }
    }
  }

  private func customAction(_ name: String, id: String) -> UIAccessibilityCustomAction {
    UIAccessibilityCustomAction(name: name) { [weak self] _ in
      self?.onAction?.callAndForget(id)
      return true
    }
  }

  // MARK: Gestures

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard gestureRecognizer === pan else {
      return super.gestureRecognizerShouldBegin(gestureRecognizer)
    }
    guard !dismissed else { return false }
    let velocity = pan.velocity(in: self)
    guard abs(velocity.x) > abs(velocity.y) else { return false }
    guard reveal > 0 || velocity.x < 0 else { return false }
    resolveLazyActions(force: true)
    return !actions.isEmpty
  }

  /// A row that reports a press after a short hold (Pressable's `onPressStart`) may already hold
  /// the touch when the drag starts; the swipe runs alongside it and cancels it on begin.
  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
  ) -> Bool {
    other is UILongPressGestureRecognizer && other.view?.isDescendant(of: self) == true
  }

  @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
    switch recognizer.state {
    case .began:
      cancelContentHolds()
      if let animator, animator.isRunning {
        let current = contentViews.first?.layer.presentation()?.affineTransform().tx ?? -reveal
        animator.stopAnimation(true)
        reveal = max(-current, 0)
      }
      animator = nil
      panStartReveal = reveal
      armed = reveal >= fullSwipeThreshold
      if let other = Self.openRow, other !== self { other.close() }
      Self.openRow = self
      haptics.prepare()
    case .changed:
      let limit = actions.first?.fullSwipe == "none" ? actionsWidth : bounds.width
      reveal = min(max(panStartReveal - recognizer.translation(in: self).x, 0), limit)
      let nowArmed = reveal >= fullSwipeThreshold
      if nowArmed, !armed { haptics.impactOccurred() }
      armed = nowArmed
      apply()
    case .ended, .cancelled, .failed:
      let velocity = recognizer.velocity(in: self).x
      if recognizer.state == .ended, reveal >= fullSwipeThreshold {
        commitFullSwipe()
        return
      }
      let projected = reveal - velocity * 0.05
      let opens =
        recognizer.state == .ended
        && (panStartReveal > 0
          ? projected >= actionsWidth * 0.58 : projected > actionsWidth * 0.42)
      if !opens, Self.openRow === self { Self.openRow = nil }
      settle(to: opens ? actionsWidth : 0, velocity: velocity)
    default:
      break
    }
  }

  private func cancelContentHolds() {
    func visit(_ view: UIView) {
      for recognizer in view.gestureRecognizers ?? []
      where recognizer is UILongPressGestureRecognizer
        && (recognizer.state == .began || recognizer.state == .changed)
      {
        recognizer.isEnabled = false
        recognizer.isEnabled = true
      }
      view.subviews.forEach(visit)
    }
    contentViews.forEach(visit)
  }

  @objc private func coverTapped() {
    guard !dismissed else { return }
    close()
  }

  @objc private func scrollDragged(_ recognizer: UIPanGestureRecognizer) {
    guard recognizer.state == .began, !dismissed, reveal > 0 else { return }
    close()
  }

  // MARK: Animation

  private func settle(to target: CGFloat, velocity: CGFloat) {
    animator?.stopAnimation(true)
    let distance = target - reveal
    // Matches apps/mobile's spring: damping 26, mass 0.7, stiffness 330.
    let initial = distance == 0 ? 0 : -velocity / distance
    let timing = UISpringTimingParameters(
      mass: 0.7, stiffness: 330, damping: 26,
      initialVelocity: CGVector(dx: min(max(initial, -30), 30), dy: 0))
    let animator = UIViewPropertyAnimator(duration: 0, timingParameters: timing)
    reveal = target
    animator.addAnimations { [weak self] in self?.apply() }
    animator.addCompletion { [weak self] _ in self?.animator = nil }
    self.animator = animator
    animator.startAnimation()
  }

  private func commitFullSwipe() {
    guard let action = actions.first, action.fullSwipe != "none" else { return }
    if action.fullSwipe == "close" {
      close()
      onAction?.callAndForget(action.id)
      return
    }
    animator?.stopAnimation(true)
    dismissed = true
    if Self.openRow === self { Self.openRow = nil }
    reveal = max(reveal, bounds.width)
    let animator = UIViewPropertyAnimator(
      duration: 0.22, controlPoint1: CGPoint(x: 0.215, y: 0.61), controlPoint2: CGPoint(x: 0.355, y: 1))
    animator.addAnimations { [weak self] in
      guard let self else { return }
      for view in self.contentViews { view.transform = CGAffineTransform(translationX: -self.reveal, y: 0) }
      self.actionsView.alpha = 0
    }
    animator.addCompletion { [weak self] _ in
      guard let self else { return }
      self.animator = nil
      self.apply()
      guard self.dismissed else { return }
      self.gapClose = SwipeGapClose.start(after: self) { [weak self] in self?.close() }
      self.onAction?.callAndForget(action.id)
    }
    self.animator = animator
    animator.startAnimation()
  }
}

/// One action slot: a colored circle (a pill while a full swipe stretches it) and a label under it.
private final class SwipeActionButton: UIButton {
  let pill = UIView()
  let icon = UIImageView()
  let label = UILabel()

  init(action: SwipeAction, labelColor: UIColor) {
    super.init(frame: .zero)
    accessibilityLabel = action.accessibilityLabel
    pill.backgroundColor = cssColor(action.fill) ?? .secondarySystemFill
    pill.isUserInteractionEnabled = false
    icon.image = UIImage(systemName: action.systemImage)
    icon.tintColor = cssColor(action.iconColor) ?? .white
    icon.contentMode = .center
    label.text = action.title
    label.textColor = labelColor
    label.textAlignment = .center
    label.font = UIFontMetrics(forTextStyle: .caption2).scaledFont(
      for: .systemFont(ofSize: 10, weight: .medium), maximumPointSize: 11)
    label.adjustsFontForContentSizeCategory = true
    label.lineBreakMode = .byClipping
    for view in [pill, icon, label] as [UIView] {
      view.isUserInteractionEnabled = false
      addSubview(view)
    }
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override var isHighlighted: Bool {
    didSet {
      let opacity: CGFloat = isHighlighted ? 0.72 : 1
      for view in [pill, icon] as [UIView] { view.layer.opacity = Float(opacity) }
    }
  }
}

/// A CSS color: `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb(r, g, b)` or `rgba(r, g, b, a)`.
func cssColor(_ value: String) -> UIColor? {
  let text = value.trimmingCharacters(in: .whitespaces).lowercased()
  if text.hasPrefix("#") {
    var hex = String(text.dropFirst())
    if hex.count == 3 { hex = hex.map { "\($0)\($0)" }.joined() }
    if hex.count == 6 { hex += "ff" }
    guard hex.count == 8, let rgba = UInt32(hex, radix: 16) else { return nil }
    return UIColor(
      red: CGFloat((rgba >> 24) & 0xff) / 255, green: CGFloat((rgba >> 16) & 0xff) / 255,
      blue: CGFloat((rgba >> 8) & 0xff) / 255, alpha: CGFloat(rgba & 0xff) / 255)
  }
  guard let open = text.firstIndex(of: "("), text.hasSuffix(")"),
    text.hasPrefix("rgb")
  else { return nil }
  let parts = text[text.index(after: open)..<text.index(before: text.endIndex)]
    .split(separator: ",").map { Double($0.trimmingCharacters(in: .whitespaces)) }
  guard parts.count == 3 || parts.count == 4, let red = parts[0], let green = parts[1],
    let blue = parts[2]
  else { return nil }
  let alpha = parts.count == 4 ? parts[3] : 1
  guard let alpha else { return nil }
  return UIColor(red: red / 255, green: green / 255, blue: blue / 255, alpha: alpha)
}

/**
 * The rows below a swiped-away row slide up at once, like Gmail, rather than jumping when the
 * list's update round-trips. Each row is drawn where it is on its way to, whatever the list lays
 * it out at: when the update moves it up, its offset takes the move back in the same frame, so the
 * slide carries on however soon or late the update lands. The collection view owns each cell's
 * transform and lays out its content view, so the rows move by the cell layer's sublayer transform.
 */
private final class SwipeGapClose: NSObject {
  private static let duration: CFTimeInterval = 0.3
  private static let giveUpAfter: TimeInterval = 4

  private struct Row {
    weak var cell: UICollectionViewCell?
    let top: CGFloat
  }

  private weak var list: UICollectionView?
  private var rows: [Row]
  private let height: CGFloat
  private var progress: CGFloat = 0
  private var from: CGFloat = 0
  private var to: CGFloat = 1
  private var startedAt: CFTimeInterval = 0
  private var link: CADisplayLink?
  /// The list's update moved the rows; rows it left where they were (a shelf pinned below) are its call.
  private var landed = false
  private let giveUp: () -> Void
  private var giveUpTimer: Timer?

  static func start(after host: SwipeActionsHostView, giveUp: @escaping () -> Void) -> SwipeGapClose? {
    var cell: UIView? = host
    while let view = cell, !(view is UICollectionViewCell) { cell = view.superview }
    guard let cell = cell as? UICollectionViewCell else { return nil }
    var ancestor = cell.superview
    while let view = ancestor, !(view is UICollectionView) { ancestor = view.superview }
    guard let list = ancestor as? UICollectionView else { return nil }
    let rows = list.visibleCells
      .filter { $0 !== cell && $0.frame.minY >= cell.frame.maxY - 0.5 }
      .map { Row(cell: $0, top: $0.frame.minY) }
    guard !rows.isEmpty else { return nil }
    let gap = SwipeGapClose(list: list, rows: rows, height: cell.frame.height, giveUp: giveUp)
    gap.animate(to: 1)
    return gap
  }

  private init(list: UICollectionView, rows: [Row], height: CGFloat, giveUp: @escaping () -> Void) {
    self.list = list
    self.rows = rows
    self.height = height
    self.giveUp = giveUp
    super.init()
    // An action that never removes the row (the list kept it) shows it again.
    giveUpTimer = Timer.scheduledTimer(withTimeInterval: Self.giveUpAfter, repeats: false) { [weak self] _ in
      guard let self else { return }
      // Only while the row still waits here; a cell the list reused has nothing to give back.
      if self.landed { self.finish() } else { self.giveUp() }
    }
  }

  /// Back down to where the rows were, for a row that comes back.
  func reopen() {
    giveUpTimer?.invalidate()
    animate(to: 0)
  }

  private func animate(to target: CGFloat) {
    from = progress
    to = target
    startedAt = CACurrentMediaTime()
    if link == nil {
      let link = CADisplayLink(target: self, selector: #selector(step))
      link.add(to: .main, forMode: .common)
      self.link = link
    }
  }

  @objc private func step() {
    let t = min(1, (CACurrentMediaTime() - startedAt) / Self.duration)
    progress = from + (to - from) * Self.standard(CGFloat(t))
    rows.removeAll { row in
      guard let cell = row.cell, cell.superview === list else { return true }
      return false
    }
    if !landed, rows.contains(where: { ($0.cell?.frame.minY ?? $0.top) != $0.top }) {
      landed = true
      giveUpTimer?.invalidate()
      rows.removeAll { row in
        guard let cell = row.cell, cell.frame.minY == row.top else { return false }
        cell.layer.sublayerTransform = CATransform3DIdentity
        return true
      }
    }
    for row in rows {
      guard let cell = row.cell else { continue }
      cell.layer.sublayerTransform = CATransform3DMakeTranslation(0, row.top - height * progress - cell.frame.minY, 0)
    }
    guard t >= 1 else { return }
    // Done once the rows are back where they were, or the list has moved them all into place.
    if to == 0 || landed { finish() }
  }

  private func finish() {
    giveUpTimer?.invalidate()
    link?.invalidate()
    link = nil
    for row in rows { row.cell?.layer.sublayerTransform = CATransform3DIdentity }
    rows.removeAll()
  }

  /// Material's standard curve, cubic-bezier(0.2, 0, 0, 1): it eases in, so the rows don't leap on the first frame.
  private static func standard(_ x: CGFloat) -> CGFloat {
    let (x1, y1, x2, y2): (CGFloat, CGFloat, CGFloat, CGFloat) = (0.2, 0, 0, 1)
    func bezier(_ t: CGFloat, _ a: CGFloat, _ b: CGFloat) -> CGFloat {
      3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t
    }
    var lo: CGFloat = 0
    var hi: CGFloat = 1
    for _ in 0..<20 {
      let mid = (lo + hi) / 2
      if bezier(mid, x1, x2) < x { lo = mid } else { hi = mid }
    }
    return bezier((lo + hi) / 2, y1, y2)
  }
}

