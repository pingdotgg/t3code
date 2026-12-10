internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridScrollPullView: HybridScrollPullViewSpec {
  typealias AllowedChildrenType = any View

  let view = ScrollPullHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var enabled: Bool = false {
    didSet { view.enabled = enabled }
  }

  func setOnPull(listener: (any Callback<(Double, Double, Double), Void>)?) throws {
    view.onPull = listener
  }

  func setOnPullEnd(listener: (any Callback<(Bool), Void>)?) throws {
    view.onPullEnd = listener
  }
}

/// apps/mobile's T3ScrollPullView: follows the first scroll view's own pan as a second target, so
/// scrolling, selection and menus behave as if this view were not there.
final class ScrollPullHostView: UIView {
  var enabled = false {
    didSet { if !enabled { end(released: false) } }
  }
  var onPull: (any Callback<(Double, Double, Double), Void>)?
  var onPullEnd: (any Callback<(Bool), Void>)?
  private weak var scrollView: UIScrollView?
  private var pullStart: CGPoint?
  private var pulling = false
  private var ignoringDrag = false

  override init(frame: CGRect) {
    super.init(frame: frame)
    KeyboardVisibility.start()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    if scrollView?.isDescendant(of: self) != true {
      watch(firstScrollView())
    }
    return super.hitTest(point, with: event)
  }

  override func willMove(toWindow newWindow: UIWindow?) {
    super.willMove(toWindow: newWindow)
    if newWindow == nil { end(released: false) }
  }

  private func watch(_ next: UIScrollView?) {
    scrollView?.panGestureRecognizer.removeTarget(self, action: #selector(panned(_:)))
    scrollView = next
    next?.panGestureRecognizer.addTarget(self, action: #selector(panned(_:)))
  }

  private func firstScrollView() -> UIScrollView? {
    var level = subviews
    while !level.isEmpty {
      if let found = level.lazy.compactMap({ $0 as? UIScrollView }).first {
        return found
      }
      level = level.flatMap(\.subviews)
    }
    return nil
  }

  @objc private func panned(_ pan: UIPanGestureRecognizer) {
    switch pan.state {
    case .began:
      ignoringDrag = !enabled || KeyboardVisibility.isVisible
      track(pan)
    case .changed:
      track(pan)
    case .ended:
      end(released: true)
    case .cancelled, .failed:
      end(released: false)
    default:
      break
    }
  }

  private func track(_ pan: UIPanGestureRecognizer) {
    guard let scrollView, !ignoringDrag else { return }
    let inset = scrollView.adjustedContentInset
    let end = max(-inset.top, scrollView.contentSize.height + inset.bottom - scrollView.bounds.height)
    let distance = max(0, scrollView.contentOffset.y - end)
    let finger = pan.location(in: nil)
    guard distance > 0 else {
      if pullStart != nil {
        pullStart = nil
        emit(distance: 0, dx: 0, dy: 0)
      }
      return
    }
    let translation = pan.translation(in: nil)
    let start = pullStart
      ?? (pan.state == .began ? CGPoint(x: finger.x - translation.x, y: finger.y - translation.y) : finger)
    pullStart = start
    emit(distance: distance, dx: finger.x - start.x, dy: start.y - finger.y)
  }

  private func emit(distance: CGFloat, dx: CGFloat, dy: CGFloat) {
    pulling = true
    try? onPull?.callSync((Double(distance), Double(dx), Double(dy)))
  }

  private func end(released: Bool) {
    if pulling {
      try? onPullEnd?.callSync(released)
    }
    pulling = false
    pullStart = nil
    ignoringDrag = false
  }
}

/// Whether the software keyboard is on screen, from UIKit's show and hide notifications.
private enum KeyboardVisibility {
  private(set) static var isVisible = false
  private static var observers: [NSObjectProtocol] = []

  static func start() {
    guard observers.isEmpty else { return }
    let center = NotificationCenter.default
    observers = [
      center.addObserver(
        forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main
      ) { note in
        let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect ?? .zero
        isVisible = frame.height > 0
      },
      center.addObserver(
        forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main
      ) { _ in
        isVisible = false
      },
    ]
  }
}
