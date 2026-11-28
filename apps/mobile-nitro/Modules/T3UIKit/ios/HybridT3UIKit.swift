internal import Foundation
internal import NitroModules
internal import UIKit

final class HybridT3UIKit: HybridT3UIKitSpec {
  private var listener: (any Callback<(Double, Double), Void>)?
  private var observer: NSObjectProtocol?

  func setOnFrameChange(listener: (any Callback<(Double, Double), Void>)?) throws {
    self.listener = listener
    if listener != nil, observer == nil {
      observer = NotificationCenter.default.addObserver(
        forName: UIResponder.keyboardWillChangeFrameNotification,
        object: nil,
        queue: .main
      ) { [weak self] notification in
        self?.keyboardWillChangeFrame(notification)
      }
    } else if listener == nil, let observer {
      NotificationCenter.default.removeObserver(observer)
      self.observer = nil
    }
  }

  func dismiss() throws {
    DispatchQueue.main.async {
      UIApplication.shared.sendAction(
        #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
  }

  func hideFlippedScrollEdgeEffects() throws {
    DispatchQueue.main.async {
      guard #available(iOS 26.0, *) else { return }
      for scene in UIApplication.shared.connectedScenes {
        for window in (scene as? UIWindowScene)?.windows ?? [] {
          Self.hideEdgeEffects(in: window, flipped: false)
        }
      }
    }
  }

  @available(iOS 26.0, *)
  private static func hideEdgeEffects(in view: UIView, flipped ancestorFlipped: Bool) {
    // Nitro may flip a wrapper rather than the scroll view itself, so the flag flows down.
    let flipped = ancestorFlipped || view.layer.transform.m22 < 0 || view.transform.d < 0
    if flipped, let scrollView = view as? UIScrollView {
      scrollView.topEdgeEffect.isHidden = true
      scrollView.bottomEdgeEffect.isHidden = true
    }
    for subview in view.subviews { hideEdgeEffects(in: subview, flipped: flipped) }
  }

  private func keyboardWillChangeFrame(_ notification: Notification) {
    guard let listener, let info = notification.userInfo,
      let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue
    else { return }
    let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
    let screen = (notification.object as? UIScreen)?.bounds ?? UIScreen.main.bounds
    listener.callAndForget((Double(max(0, screen.maxY - end.minY)), duration))
  }

  deinit {
    if let observer { NotificationCenter.default.removeObserver(observer) }
  }
}
