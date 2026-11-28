import ExpoModulesCore
import UIKit

public final class T3ScrollPullModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3ScrollPull")

    View(T3ScrollPullView.self) {
      Events("onPull", "onPullEnd")
    }
  }
}

final class T3ScrollPullView: ExpoView {
  let onPull = EventDispatcher()
  let onPullEnd = EventDispatcher()
  private weak var scrollView: UIScrollView?
  private var pullStart: CGPoint?
  private var pulling = false

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    if scrollView?.isDescendant(of: self) != true {
      watch(firstScrollView())
    }
    return super.hitTest(point, with: event)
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
    case .began, .changed:
      track(pan)
    case .ended:
      end(pan, released: true)
    case .cancelled, .failed:
      end(pan, released: false)
    default:
      break
    }
  }

  private func track(_ pan: UIPanGestureRecognizer) {
    guard let scrollView else { return }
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
    onPull(["distance": Double(distance), "dx": Double(dx), "dy": Double(dy)])
  }

  private func end(_ pan: UIPanGestureRecognizer, released: Bool) {
    if pulling {
      onPullEnd(["released": released, "velocity": Double(pan.velocity(in: nil).y / 1000)])
    }
    pulling = false
    pullStart = nil
  }
}
