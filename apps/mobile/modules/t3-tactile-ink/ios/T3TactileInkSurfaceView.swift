import ExpoModulesCore
import UIKit.UIGestureRecognizerSubclass

final class T3TactileInkSurfaceView: ExpoView {
  let onStrokeBegin = EventDispatcher()
  let onStrokeMove = EventDispatcher()
  let onStrokeEnd = EventDispatcher()
  let onStrokeCancel = EventDispatcher()

  private let recognizer = T3TactileInkTouchGestureRecognizer(target: nil, action: nil)
  private let hapticsEngine = T3TactileInkHapticsEngine(configureRecordingSession: true)
  private var previous: (point: CGPoint, time: TimeInterval)?
  private var baselineRadius = 13.0

  var hapticsEnabled = true {
    didSet {
      hapticsEngine.setEnabled(hapticsEnabled)
      if hapticsEnabled && drawingEnabled && window != nil {
        hapticsEngine.prewarm()
      }
    }
  }

  var drawingEnabled = true {
    didSet {
      isUserInteractionEnabled = drawingEnabled
      if !drawingEnabled { stopDrawing() }
      else if hapticsEnabled && window != nil { hapticsEngine.prewarm() }
      recognizer.isEnabled = drawingEnabled
    }
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    isOpaque = false
    isMultipleTouchEnabled = true
    addGestureRecognizer(recognizer)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    drawingEnabled ? super.hitTest(point, with: event) : nil
  }

  override func willMove(toWindow newWindow: UIWindow?) {
    if newWindow == nil { stopDrawing() }
    super.willMove(toWindow: newWindow)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil && drawingEnabled && hapticsEnabled {
      hapticsEngine.prewarm()
    }
  }

  fileprivate func beginStroke(_ touch: UITouch) {
    guard drawingEnabled else { return }
    let radius = Double(touch.majorRadius)
    baselineRadius = radius.isFinite && radius > 0 ? min(13, radius) : 13
    let point = touch.location(in: self)
    previous = (point, touch.timestamp)
    onStrokeBegin(payload(point, time: touch.timestamp, pressure: pressure(for: touch)))
    if hapticsEnabled { hapticsEngine.beginStroke() }
  }

  fileprivate func moveStroke(_ touch: UITouch) {
    guard let previous else { return }
    let point = touch.location(in: self)
    let pressure = pressure(for: touch)
    if hapticsEnabled {
      let distance = Double(hypot(point.x - previous.point.x, point.y - previous.point.y))
      let elapsed = touch.timestamp - previous.time
      hapticsEngine.updateMotion(
        speedPointsPerSecond: elapsed > 0 ? distance / elapsed : 0,
        travelDistancePoints: distance,
        pressure: pressure
      )
    }
    self.previous = (point, touch.timestamp)
    onStrokeMove(payload(point, time: touch.timestamp, pressure: pressure))
  }

  fileprivate func endStroke(_ touch: UITouch) {
    guard previous != nil else { return }
    previous = nil
    if hapticsEnabled { hapticsEngine.endStroke() }
    onStrokeEnd(payload(touch.location(in: self), time: touch.timestamp, pressure: pressure(for: touch)))
  }

  fileprivate func cancelStroke() {
    guard previous != nil else { return }
    previous = nil
    hapticsEngine.cancelStroke()
    onStrokeCancel()
  }

  private func stopDrawing() {
    cancelStroke()
    hapticsEngine.stop()
  }

  private func payload(_ point: CGPoint, time: TimeInterval, pressure: Double?) -> [String: Any] {
    var result: [String: Any] = ["x": point.x, "y": point.y, "timestamp": time * 1000]
    if let pressure { result["pressure"] = pressure }
    return result
  }

  private func pressure(for touch: UITouch) -> Double? {
    let force = Double(touch.force)
    let maximum = Double(touch.maximumPossibleForce)
    let isPencil = touch.type == .pencil
    if force.isFinite, force > 0, maximum.isFinite {
      if maximum > 0 { return clampPressure(force / maximum) }
      if isPencil { return clampPressure(force) }
    }
    #if targetEnvironment(simulator)
    return nil
    #else
    let radius = Double(touch.majorRadius)
    guard !isPencil, radius.isFinite, radius > 0 else { return nil }
    return clampPressure((radius - baselineRadius) / (27 - baselineRadius))
    #endif
  }

  private func clampPressure(_ value: Double) -> Double {
    // Scrawl treats zero as missing pressure and switches to velocity tapering.
    max(0.02, min(1, value))
  }
}

private final class T3TactileInkTouchGestureRecognizer: UIGestureRecognizer {
  private var tracked: UITouch?
  private var surface: T3TactileInkSurfaceView? { view as? T3TactileInkSurfaceView }

  override func shouldBeRequiredToFail(by otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    otherGestureRecognizer is UIPanGestureRecognizer && !(otherGestureRecognizer is UIScreenEdgePanGestureRecognizer)
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesBegan(touches, with: event)
    guard tracked == nil, touches.count == 1, let touch = touches.first else {
      cancel()
      return
    }
    tracked = touch
    state = .began
    surface?.beginStroke(touch)
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesMoved(touches, with: event)
    guard let tracked, touches.contains(tracked) else { return }
    state = .changed
    surface?.moveStroke(tracked)
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesEnded(touches, with: event)
    guard let tracked, touches.contains(tracked) else { return }
    surface?.endStroke(tracked)
    self.tracked = nil
    state = .ended
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesCancelled(touches, with: event)
    cancel()
  }

  private func cancel() {
    surface?.cancelStroke()
    state = tracked == nil ? .failed : .cancelled
    tracked = nil
  }

  override func reset() {
    super.reset()
    if tracked != nil { surface?.cancelStroke() }
    tracked = nil
  }
}
