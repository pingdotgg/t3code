import ExpoModulesCore
import UIKit

/// Lets a swipe toward the trailing edge that starts anywhere in the page this marker sits in open
/// a hidden sidebar. Where the sidebar lies over the page, it moves with the finger: UIKit's own
/// swipe does that from the screen edge only, so this one scrubs the same change of display mode.
/// Elsewhere the swipe is reported and the sidebar animates in.
final class T3SidebarSwipeView: ExpoView {
  let onSidebarSwipe = EventDispatcher()
  let onSidebarSwipeActive = EventDispatcher()
  var enabled = true {
    didSet {
      recognizer.isEnabled = enabled && slide == nil
      if !enabled { active = false }
    }
  }
  /// Whether a swipe is under way, from its start until the sidebar has come to rest.
  private var active = false {
    didSet {
      if active != oldValue { onSidebarSwipeActive(["active": active]) }
    }
  }
  private lazy var recognizer = T3SidebarSwipeRecognizer(target: self, action: #selector(swiped(_:)))
  private var reported = false
  private var furthest: CGFloat = 0
  private var slide: UIViewPropertyAnimator?
  private var slideWidth: CGFloat = 320
  private var settling = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
  }

  deinit {
    // UIKit raises when an animator goes away paused.
    if let slide, slide.state == .active {
      slide.stopAnimation(false)
      slide.finishAnimation(at: .start)
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if slide == nil { active = false } else { endSlide(opens: false) }
    recognizer.view?.removeGestureRecognizer(recognizer)
    guard window != nil else { return }
    // The page's own view sees every touch in the page.
    var responder = next
    while let current = responder, !(current is UIViewController) {
      responder = current.next
    }
    (responder as? UIViewController)?.view.addGestureRecognizer(recognizer)
  }

  @objc private func swiped(_ pan: UIPanGestureRecognizer) {
    switch pan.state {
    case .began:
      reported = false
      furthest = recognizer.travel
      active = true
      cancelSurfaceTouches()
      beginSlide()
    case .changed:
      furthest = max(furthest, recognizer.travel)
      if let slide {
        slide.fractionComplete = min(max(recognizer.travel / slideWidth, 0), 1)
      } else if !reported, recognizer.travel > 24 {
        reported = true
        onSidebarSwipe()
      }
    case .ended:
      let travel = recognizer.travel
      let speed = recognizer.speed
      // A flick decides. At rest a short swipe is enough, unless it came back toward where it
      // started and left the sidebar less than half out.
      let stays = travel > furthest - 24 || (slide != nil && travel > slideWidth / 2)
      let opens = speed > 200 || (speed > -200 && travel > 12 && stays)
      if slide != nil {
        endSlide(opens: opens)
      } else {
        active = false
        if opens, !reported { onSidebarSwipe() }
      }
    case .cancelled, .failed:
      if slide == nil { active = false } else { endSlide(opens: false) }
    default:
      break
    }
  }

  private func beginSlide() {
    guard slide == nil, let split = recognizer.overlaySplit, let columns = split.viewIfLoaded else { return }
    columns.layoutIfNeeded()
    let slide = UIViewPropertyAnimator(duration: 0.35, curve: .linear) {
      split.preferredDisplayMode = .oneOverSecondary
      columns.layoutIfNeeded()
    }
    slide.addCompletion { [weak self, weak split] position in
      if position != .end, let split {
        // The animator put the views back; the split view still has to hear the sidebar is hidden.
        UIView.performWithoutAnimation {
          split.preferredDisplayMode = .secondaryOnly
          split.viewIfLoaded?.layoutIfNeeded()
        }
      }
      guard let self else { return }
      self.slide = nil
      self.settling = false
      self.recognizer.isEnabled = self.enabled
      if position == .end { self.onSidebarSwipe() }
      self.active = false
    }
    slide.pauseAnimation()
    let width = split.primaryColumnWidth
    slideWidth = width > 1 ? width : 320
    self.slide = slide
  }

  private func endSlide(opens: Bool) {
    guard let slide, !settling else { return }
    settling = true
    // The next swipe waits for the sidebar to come to rest.
    recognizer.isEnabled = false
    slide.isReversed = !opens
    slide.continueAnimation(withTimingParameters: UICubicTimingParameters(animationCurve: .easeOut), durationFactor: 0)
  }

  // The surface handler is an ancestor's, so UIKit leaves its touch alive: a row under the
  // finger would still take the press when the finger lifts.
  private func cancelSurfaceTouches() {
    var current = recognizer.view
    while let view = current {
      for other in view.gestureRecognizers ?? []
      where NSStringFromClass(type(of: other)) == "RCTSurfaceTouchHandler" {
        other.isEnabled = false
        other.isEnabled = true
      }
      current = view.superview
    }
  }
}

private final class T3SidebarSwipeRecognizer: UIPanGestureRecognizer, UIGestureRecognizerDelegate {
  private weak var touchedView: UIView?

  override init(target: Any?, action: Selector?) {
    super.init(target: target, action: action)
    delegate = self
  }

  /// How far the swipe has gone toward the trailing edge.
  var travel: CGFloat {
    guard let page = view else { return 0 }
    let distance = translation(in: page).x
    return page.effectiveUserInterfaceLayoutDirection == .rightToLeft ? -distance : distance
  }

  /// How fast the swipe is heading toward the trailing edge.
  var speed: CGFloat {
    guard let page = view else { return 0 }
    let motion = velocity(in: page).x
    return page.effectiveUserInterfaceLayoutDirection == .rightToLeft ? -motion : motion
  }

  /// The split view around the page, if its sidebar is hidden and lies over the page when shown.
  var overlaySplit: UISplitViewController? {
    guard let split = (view?.next as? UIViewController)?.splitViewController,
      !split.isCollapsed, split.preferredSplitBehavior == .overlay, split.displayMode == .secondaryOnly
    else { return nil }
    return split
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    touchedView = touch.view
    return true
  }

  func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard let page = view else { return false }
    let motion = velocity(in: page)
    let rightToLeft = page.effectiveUserInterfaceLayoutDirection == .rightToLeft
    let forward = rightToLeft ? -motion.x : motion.x
    // Clearly sideways; anything steeper is a scroll.
    guard forward > 0, forward > abs(motion.y) * 2 else { return false }
    // The same swipe goes back where there is a page to go back to.
    if let stack = (page.next as? UIViewController)?.navigationController, stack.viewControllers.count > 1 {
      return false
    }
    var current = touchedView
    while let candidate = current, candidate !== page {
      if candidate is UISlider { return false }
      if let scrollView = candidate as? UIScrollView, canScrollBack(scrollView, rightToLeft: rightToLeft) {
        return false
      }
      current = candidate.superview
    }
    return true
  }

  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    guard let page = view, let host = otherGestureRecognizer.view else { return false }
    // A scroll view would otherwise claim a swipe that drifts a little up or down. Failing on
    // anything steeper hands it straight back, so scrolling starts no later than before.
    if let scrollView = host as? UIScrollView {
      return scrollView.panGestureRecognizer === otherGestureRecognizer && scrollView.isDescendant(of: page)
    }
    // The split view's edge swipe would slide the same sidebar; two hands on it fight. Back's
    // edge swipe belongs to the stack inside the split view and is left alone.
    guard otherGestureRecognizer is UIScreenEdgePanGestureRecognizer, let split = overlaySplit?.viewIfLoaded,
      host.isDescendant(of: split)
    else { return false }
    let stack = (page.next as? UIViewController)?.navigationController?.viewIfLoaded
    return stack.map { !host.isDescendant(of: $0) } ?? true
  }

  /// Whether the swipe would scroll this view toward its leading edge, which it keeps doing first.
  private func canScrollBack(_ scrollView: UIScrollView, rightToLeft: Bool) -> Bool {
    guard scrollView.isScrollEnabled else { return false }
    let inset = scrollView.adjustedContentInset
    let offset = scrollView.contentOffset.x
    return rightToLeft
      ? offset < scrollView.contentSize.width + inset.right - scrollView.bounds.width - 1
      : offset > 1 - inset.left
  }
}
