import ExpoModulesCore
import UIKit
import UIKit.UIGestureRecognizerSubclass

public final class T3ScrollPullModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3ScrollPull")

    View(T3ScrollPullView.self) {
      Events("onFinger")
    }
  }
}

/// Reports the first finger's window position on the main thread, so a Reanimated worklet reads
/// it the moment UIKit does, even while the feed inside scrolls and JS is busy.
final class T3ScrollPullView: ExpoView {
  let onFinger = EventDispatcher()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    addGestureRecognizer(T3FingerWatcher())
  }

  fileprivate func report(_ touch: UITouch, down: Bool) {
    let point = touch.location(in: nil)
    onFinger(["x": Double(point.x), "y": Double(point.y), "down": down])
  }
}

/// Watches touches and never recognizes, so nothing under it waits for it or loses its touches,
/// and the scroll view's pan cannot fail it once the feed starts scrolling.
private final class T3FingerWatcher: UIGestureRecognizer {
  private weak var finger: UITouch?

  init() {
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
  }

  override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool {
    false
  }

  override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool {
    false
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesBegan(touches, with: event)
    guard finger == nil, let touch = touches.first else { return }
    finger = touch
    (view as? T3ScrollPullView)?.report(touch, down: true)
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesMoved(touches, with: event)
    guard let finger, touches.contains(finger) else { return }
    (view as? T3ScrollPullView)?.report(finger, down: false)
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesEnded(touches, with: event)
    finish(touches, event: event)
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesCancelled(touches, with: event)
    finish(touches, event: event)
  }

  override func reset() {
    super.reset()
    finger = nil
  }

  private func finish(_ touches: Set<UITouch>, event: UIEvent) {
    if let finger, touches.contains(finger) {
      self.finger = nil
    }
    let lifted = event.allTouches?.allSatisfy { $0.phase == .ended || $0.phase == .cancelled } ?? true
    if lifted {
      state = .failed
    }
  }
}
