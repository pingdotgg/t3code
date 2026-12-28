internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridShimmerView: HybridShimmerViewSpec {
  typealias AllowedChildrenType = any View

  let view = ShimmerHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var active: Bool = false {
    didSet { view.active = active }
  }
}

/// Masks its last subview to a 72 pt gradient band that steps across the bounds like apps/mobile's
/// work shimmer. A timer moves the band 12 times per sweep, then pauses, so nothing animates per
/// frame; the band sits offscreen while stopped.
final class ShimmerHostView: UIView {
  private static let bandWidth: CGFloat = 72
  private static let steps = 12
  private static let stepInterval: TimeInterval = 1.35 / Double(steps)
  private static let pause: TimeInterval = 1.45

  private let band = CAGradientLayer()
  private var step = 0
  private var timer: Timer?
  private weak var maskedView: UIView?

  var active = false {
    didSet { if active != oldValue { updateRunning() } }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    band.startPoint = CGPoint(x: 0, y: 0.5)
    band.endPoint = CGPoint(x: 1, y: 0.5)
    band.colors = [0, 0.12, 0.55, 1, 0.55, 0.12, 0].map {
      UIColor.white.withAlphaComponent($0).cgColor
    }
    band.locations = [0, 0.15, 0.35, 0.5, 0.65, 0.85, 1]
    let center = NotificationCenter.default
    for name in [
      UIApplication.didBecomeActiveNotification, UIApplication.willResignActiveNotification,
      UIAccessibility.reduceMotionStatusDidChangeNotification,
    ] {
      center.addObserver(self, selector: #selector(updateRunning), name: name, object: nil)
    }
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    timer?.invalidate()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateRunning()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if maskedView !== subviews.last {
      maskedView?.layer.mask = nil
      maskedView?.accessibilityElementsHidden = false
      maskedView = subviews.last
      maskedView?.layer.mask = band
      // The highlight duplicates the base copy, so VoiceOver reads the label once.
      maskedView?.accessibilityElementsHidden = true
    }
    placeBand()
  }

  @objc private func updateRunning() {
    let running =
      active && window != nil && UIApplication.shared.applicationState == .active
      && !UIAccessibility.isReduceMotionEnabled
    if running == (timer != nil) { return }
    timer?.invalidate()
    timer = nil
    step = 0
    placeBand()
    if running { schedule(after: Self.stepInterval) }
  }

  private func schedule(after interval: TimeInterval) {
    timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: false) { [weak self] _ in
      self?.advance()
    }
  }

  private func advance() {
    step = step % Self.steps + 1
    placeBand()
    schedule(after: step == Self.steps ? Self.pause + Self.stepInterval : Self.stepInterval)
  }

  /// Step 0 and the last step both sit just off the content, as in apps/mobile.
  private func placeBand() {
    let progress = CGFloat(step) / CGFloat(Self.steps)
    let x = -Self.bandWidth + progress * (bounds.width + Self.bandWidth)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    band.frame = CGRect(x: x, y: 0, width: Self.bandWidth, height: bounds.height)
    CATransaction.commit()
  }
}
