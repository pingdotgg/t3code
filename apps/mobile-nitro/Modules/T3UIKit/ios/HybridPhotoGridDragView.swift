internal import NitroModules
internal import NitroUIRenderer
internal import QuartzCore
internal import UIKit.UIGestureRecognizerSubclass

final class HybridPhotoGridDragView: HybridPhotoGridDragViewSpec {
  typealias AllowedChildrenType = any View

  let view = NitroPhotoGridDragHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var dragEnabled: Bool = false {
    didSet { view.dragEnabled = dragEnabled }
  }
  var columns: Double = 3 {
    didSet { view.columns = max(1, Int(columns.rounded())) }
  }
  var tileSize: Double = 0 {
    didSet { view.tileSize = tileSize }
  }
  var gap: Double = 2 {
    didSet { view.gap = gap }
  }
  var leadingCount: Double = 0 {
    didSet { view.leadingCount = max(0, Int(leadingCount.rounded())) }
  }
  var photoCount: Double = 0 {
    didSet { view.photoCount = max(0, Int(photoCount.rounded())) }
  }
  var contentInsetLeft: Double = 0 {
    didSet { view.contentInsetLeft = contentInsetLeft }
  }
  var contentInsetTop: Double = 2 {
    didSet { view.contentInsetTop = contentInsetTop }
  }
  var bottomAutoScrollInset: Double = 16 {
    didSet { view.bottomAutoScrollInset = bottomAutoScrollInset }
  }

  func setOnDragSelect(listener: (any Callback<(String, Double, Double), Void>)?) throws {
    view.onDragSelect = listener
  }
}

private final class NitroWeakDisplayLinkTarget: NSObject {
  weak var owner: NitroPhotoGridDragHostView?

  init(owner: NitroPhotoGridDragHostView) {
    self.owner = owner
  }

  @objc func tick(_ link: CADisplayLink) {
    owner?.autoScrollTick(link)
  }
}

/// Recognizes both native iOS grid multi-selection gestures:
/// - 1-finger horizontal-initiated drag (iOS Photos `PXSwipeSelectionManager` / PHPicker), preserving vertical scroll
/// - 2-finger pan in any direction (iOS 13+ `UICollectionView` multiple selection interaction) with 1-finger continuation
private final class NitroPhotoDragSelectGestureRecognizer: UIGestureRecognizer {
  private enum Constants {
    static let singleFingerSlop: CGFloat = 10
    static let twoFingerSlop: CGFloat = 6
    static let horizontalDominanceRatio: CGFloat = 1.15
  }

  var resolveAnchorIndex: ((CGPoint, [CGPoint]) -> Int?)?

  private(set) var anchorIndex: Int?
  private(set) var anchorLocation: CGPoint = .zero
  private(set) var currentLocation: CGPoint = .zero

  private var trackedTouches: [UITouch] = []
  private var initialLocations: [ObjectIdentifier: CGPoint] = [:]
  private var initialCentroid: CGPoint = .zero
  private var twoFingerStart = false

  override init(target: Any?, action: Selector?) {
    super.init(target: target, action: action)
    cancelsTouchesInView = true
    delaysTouchesBegan = false
    delaysTouchesEnded = false
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesBegan(touches, with: event)
    guard let host = view else {
      state = .failed
      return
    }
    if state == .began || state == .changed {
      return
    }
    for touch in touches where !trackedTouches.contains(touch) {
      trackedTouches.append(touch)
      initialLocations[ObjectIdentifier(touch)] = touch.location(in: host)
    }
    if trackedTouches.count > 2 {
      state = .failed
      return
    }
    if trackedTouches.count == 1 {
      let point = trackedTouches[0].location(in: host)
      initialCentroid = point
      anchorLocation = point
      currentLocation = point
      twoFingerStart = false
    } else if trackedTouches.count == 2 {
      let firstInitial =
        initialLocations[ObjectIdentifier(trackedTouches[0])] ?? trackedTouches[0].location(in: host)
      let secondInitial = trackedTouches[1].location(in: host)
      let mid = Self.centroid(of: trackedTouches, in: host)
      initialCentroid = mid
      anchorLocation = CGPoint(
        x: (firstInitial.x + secondInitial.x) * 0.5,
        y: (firstInitial.y + secondInitial.y) * 0.5
      )
      currentLocation = mid
      twoFingerStart = true
    }
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesMoved(touches, with: event)
    guard let host = view, !trackedTouches.isEmpty else { return }
    let point = Self.centroid(of: trackedTouches, in: host)
    if state == .possible {
      let dx = point.x - initialCentroid.x
      let dy = point.y - initialCentroid.y
      let distance = hypot(dx, dy)
      if twoFingerStart && trackedTouches.count >= 2 {
        guard distance >= Constants.twoFingerSlop else { return }
        let initialPoints = trackedTouches.map {
          initialLocations[ObjectIdentifier($0)] ?? $0.location(in: host)
        }
        guard let resolved = resolveAnchorIndex?(anchorLocation, initialPoints) else {
          state = .failed
          return
        }
        anchorIndex = resolved
        currentLocation = point
        state = .began
      } else {
        guard distance >= Constants.singleFingerSlop else { return }
        guard abs(dx) > abs(dy) * Constants.horizontalDominanceRatio else {
          state = .failed
          return
        }
        guard let resolved = resolveAnchorIndex?(anchorLocation, [anchorLocation]) else {
          state = .failed
          return
        }
        anchorIndex = resolved
        currentLocation = point
        state = .began
      }
    } else if state == .began || state == .changed {
      currentLocation = point
      state = .changed
    }
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesEnded(touches, with: event)
    trackedTouches.removeAll { touches.contains($0) }
    if trackedTouches.isEmpty {
      state = (state == .began || state == .changed) ? .ended : .failed
      return
    }
    if state == .possible {
      twoFingerStart = false
      let point = trackedTouches[0].location(in: view)
      initialCentroid = point
      anchorLocation = point
      currentLocation = point
    } else if state == .began || state == .changed {
      currentLocation = Self.centroid(of: trackedTouches, in: view)
      state = .changed
    }
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesCancelled(touches, with: event)
    trackedTouches.removeAll { touches.contains($0) }
    if trackedTouches.isEmpty {
      state = (state == .began || state == .changed) ? .cancelled : .failed
    }
  }

  override func reset() {
    super.reset()
    trackedTouches.removeAll()
    initialLocations.removeAll()
    initialCentroid = .zero
    anchorLocation = .zero
    currentLocation = .zero
    anchorIndex = nil
    twoFingerStart = false
  }

  private static func centroid(of touches: [UITouch], in view: UIView?) -> CGPoint {
    if touches.count >= 2 {
      let first = touches[0].location(in: view)
      let second = touches[1].location(in: view)
      return CGPoint(x: (first.x + second.x) * 0.5, y: (first.y + second.y) * 0.5)
    }
    return touches.first?.location(in: view) ?? .zero
  }
}

final class NitroPhotoGridDragHostView: UIView, UIGestureRecognizerDelegate {
  private enum AutoScroll {
    static let topZone: CGFloat = 56
    static let bottomZone: CGFloat = 64
    static let armThreshold: CGFloat = 12
    static let maxPointsPerSecond: CGFloat = 950
    static let maxFrameDelta: CFTimeInterval = 1.0 / 20.0
  }

  var dragEnabled = false {
    didSet {
      dragRecognizer.isEnabled = dragEnabled
      if !dragEnabled && activeAnchorIndex != nil {
        finishDrag(phase: "cancelled")
      }
    }
  }
  var columns = 3
  var tileSize: Double = 0
  var gap: Double = 2
  var leadingCount = 0
  var photoCount = 0
  var contentInsetLeft: Double = 0
  var contentInsetTop: Double = 2
  var bottomAutoScrollInset: Double = 16
  var onDragSelect: (any Callback<(String, Double, Double), Void>)?

  private lazy var dragRecognizer = NitroPhotoDragSelectGestureRecognizer(
    target: self,
    action: #selector(handleDrag(_:))
  )
  private weak var cachedScrollView: UIScrollView?
  private var displayLink: CADisplayLink?
  private var lastTickTime: CFTimeInterval = 0
  private var activeAnchorIndex: Int?
  private var lastEmittedIndex: Int?
  private var dragStartViewportY: CGFloat = 0
  private var topScrollArmed = true
  private var bottomScrollArmed = true
  private let selectionFeedback = UISelectionFeedbackGenerator()

  override init(frame: CGRect) {
    super.init(frame: frame)
    dragRecognizer.delegate = self
    dragRecognizer.isEnabled = false
    dragRecognizer.resolveAnchorIndex = { [weak self] primary, touchPoints in
      self?.resolveAnchor(primary: primary, touchPoints: touchPoints)
    }
    addGestureRecognizer(dragRecognizer)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    MainActor.assumeIsolated {
      displayLink?.invalidate()
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      stopAutoScroll()
      if activeAnchorIndex != nil {
        finishDrag(phase: "cancelled")
      }
      cachedScrollView = nil
    }
  }

  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    guard gestureRecognizer === dragRecognizer, dragEnabled else { return false }
    guard otherGestureRecognizer is UIPanGestureRecognizer,
          let otherView = otherGestureRecognizer.view else {
      return false
    }
    return otherView.isDescendant(of: self) || isDescendant(of: otherView)
  }

  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    false
  }

  @objc private func handleDrag(_ recognizer: NitroPhotoDragSelectGestureRecognizer) {
    switch recognizer.state {
    case .began:
      guard let anchor = recognizer.anchorIndex else { return }
      if let scrollView = findScrollView() {
        scrollView.setContentOffset(scrollView.contentOffset, animated: false)
      }
      let current = photoIndex(at: recognizer.currentLocation, clamp: true) ?? anchor
      activeAnchorIndex = anchor
      lastEmittedIndex = current
      armEdgeZones(for: recognizer.currentLocation)
      selectionFeedback.prepare()
      selectionFeedback.selectionChanged()
      onDragSelect?.callAndForget(("began", Double(anchor), Double(current)))
      startAutoScroll()

    case .changed:
      guard activeAnchorIndex != nil else { return }
      updateEdgeArming(for: recognizer.currentLocation)
      emitCurrentIndexIfChanged(at: recognizer.currentLocation)

    case .ended:
      finishDrag(phase: "ended")

    case .cancelled, .failed:
      if activeAnchorIndex != nil {
        finishDrag(phase: "cancelled")
      }

    default:
      break
    }
  }

  private func finishDrag(phase: String) {
    stopAutoScroll()
    guard let anchor = activeAnchorIndex else { return }
    let current = lastEmittedIndex ?? anchor
    activeAnchorIndex = nil
    lastEmittedIndex = nil
    onDragSelect?.callAndForget((phase, Double(anchor), Double(current)))
  }

  private func emitCurrentIndexIfChanged(at pointInHost: CGPoint) {
    guard let anchor = activeAnchorIndex,
          let current = photoIndex(at: pointInHost, clamp: true),
          current != lastEmittedIndex else {
      return
    }
    lastEmittedIndex = current
    selectionFeedback.selectionChanged()
    onDragSelect?.callAndForget(("changed", Double(anchor), Double(current)))
  }

  private func resolveAnchor(primary: CGPoint, touchPoints: [CGPoint]) -> Int? {
    if let hit = photoIndex(at: primary, clamp: false) {
      return hit
    }
    for point in touchPoints {
      if let hit = photoIndex(at: point, clamp: false) {
        return hit
      }
    }
    return nil
  }

  private func photoIndex(at pointInHost: CGPoint, clamp: Bool) -> Int? {
    guard columns > 0, tileSize > 0, photoCount > 0, let scrollView = findScrollView() else {
      return nil
    }
    let scrollTop = scrollTopInHost(scrollView)
    let viewportY = pointInHost.y - scrollTop
    let safeGap = max(0, CGFloat(gap))
    let side = CGFloat(tileSize)
    let pitch = side + safeGap
    let x = pointInHost.x - CGFloat(contentInsetLeft)
    let y = viewportY + scrollView.contentOffset.y - CGFloat(contentInsetTop)
    let totalWidth = CGFloat(columns) * side + CGFloat(max(0, columns - 1)) * safeGap

    if !clamp {
      guard x >= 0, x <= totalWidth, y >= 0 else { return nil }
      let col = min(columns - 1, Int(floor(x / pitch)))
      let row = Int(floor(y / pitch))
      let photoIndex = row * columns + col - max(0, leadingCount)
      guard photoIndex >= 0, photoIndex < photoCount else { return nil }
      return photoIndex
    }

    let col = max(0, min(columns - 1, Int(floor(x / pitch))))
    let row = max(0, Int(floor(y / pitch)))
    let photoIndex = row * columns + col - max(0, leadingCount)
    return max(0, min(photoCount - 1, photoIndex))
  }

  private func scrollTopInHost(_ scrollView: UIScrollView) -> CGFloat {
    guard let superview = scrollView.superview else { return 0 }
    return superview.convert(scrollView.frame, to: self).minY
  }

  private func findScrollView() -> UIScrollView? {
    if let cached = cachedScrollView, cached.isDescendant(of: self) {
      return cached
    }
    var level = subviews
    for _ in 0..<6 {
      var next: [UIView] = []
      for candidate in level {
        if let scrollView = candidate as? UIScrollView {
          cachedScrollView = scrollView
          return scrollView
        }
        next.append(contentsOf: candidate.subviews)
      }
      level = next
    }
    return nil
  }

  private func edgeGeometry(for scrollView: UIScrollView) -> (top: CGFloat, bottomStart: CGFloat) {
    let height = scrollView.bounds.height
    let safeBottom = min(max(0, CGFloat(bottomAutoScrollInset)), height * 0.25)
    let bottomEdge = max(AutoScroll.topZone, height - safeBottom)
    let bottomStart = max(AutoScroll.topZone, bottomEdge - AutoScroll.bottomZone)
    return (AutoScroll.topZone, bottomStart)
  }

  private func armEdgeZones(for pointInHost: CGPoint) {
    guard let scrollView = findScrollView() else {
      topScrollArmed = true
      bottomScrollArmed = true
      return
    }
    let viewportY = pointInHost.y - scrollTopInHost(scrollView)
    let zones = edgeGeometry(for: scrollView)
    dragStartViewportY = viewportY
    topScrollArmed = viewportY >= zones.top
    bottomScrollArmed = viewportY <= zones.bottomStart
  }

  private func updateEdgeArming(for pointInHost: CGPoint) {
    guard let scrollView = findScrollView() else { return }
    let viewportY = pointInHost.y - scrollTopInHost(scrollView)
    let zones = edgeGeometry(for: scrollView)
    if !topScrollArmed
      && (viewportY >= zones.top || viewportY <= dragStartViewportY - AutoScroll.armThreshold)
    {
      topScrollArmed = true
    }
    if !bottomScrollArmed
      && (viewportY <= zones.bottomStart
        || viewportY >= dragStartViewportY + AutoScroll.armThreshold)
    {
      bottomScrollArmed = true
    }
  }

  private func startAutoScroll() {
    guard displayLink == nil else { return }
    lastTickTime = CACurrentMediaTime()
    let proxy = NitroWeakDisplayLinkTarget(owner: self)
    let link = CADisplayLink(
      target: proxy,
      selector: #selector(NitroWeakDisplayLinkTarget.tick(_:))
    )
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  private func stopAutoScroll() {
    displayLink?.invalidate()
    displayLink = nil
  }

  fileprivate func autoScrollTick(_ link: CADisplayLink) {
    guard activeAnchorIndex != nil, let scrollView = findScrollView() else {
      stopAutoScroll()
      return
    }
    let now = CACurrentMediaTime()
    let dt = min(max(now - lastTickTime, 0), AutoScroll.maxFrameDelta)
    lastTickTime = now
    guard dt > 0 else { return }

    let point = dragRecognizer.currentLocation
    let viewportY = point.y - scrollTopInHost(scrollView)
    let zones = edgeGeometry(for: scrollView)

    let velocity: CGFloat
    if topScrollArmed && viewportY < zones.top {
      let intensity = min(max((zones.top - viewportY) / AutoScroll.topZone, 0), 1)
      velocity = -AutoScroll.maxPointsPerSecond * (0.15 + 0.85 * intensity * intensity)
    } else if bottomScrollArmed && viewportY > zones.bottomStart {
      let intensity = min(max((viewportY - zones.bottomStart) / AutoScroll.bottomZone, 0), 1)
      velocity = AutoScroll.maxPointsPerSecond * (0.15 + 0.85 * intensity * intensity)
    } else {
      velocity = 0
    }

    guard velocity != 0 else { return }
    let minOffsetY = -scrollView.adjustedContentInset.top
    let maxOffsetY = max(
      minOffsetY,
      scrollView.contentSize.height + scrollView.adjustedContentInset.bottom
        - scrollView.bounds.height
    )
    let nextY = min(
      max(scrollView.contentOffset.y + velocity * CGFloat(dt), minOffsetY),
      maxOffsetY
    )
    guard abs(nextY - scrollView.contentOffset.y) > 0.25 else { return }

    scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: nextY), animated: false)
    emitCurrentIndexIfChanged(at: point)
  }
}
