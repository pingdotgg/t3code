internal import Foundation
internal import NitroModules
internal import UIKit

final class HybridT3UIKit: HybridT3UIKitSpec {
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
}
