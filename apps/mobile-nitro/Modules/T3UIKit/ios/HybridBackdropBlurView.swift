internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

/// The Android composer's frosted surface. iOS composers use liquid glass instead, so here the
/// view draws only its tint.
final class HybridBackdropBlurView: HybridBackdropBlurViewSpec {
  typealias AllowedChildrenType = any View

  let view = UIView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var blurRadius: Double = 0
  var backdropColor: Double = 0

  var tintColor: Double = 0 {
    didSet {
      let rgba = UInt32(truncatingIfNeeded: Int64(tintColor))
      view.backgroundColor = UIColor(
        red: CGFloat((rgba >> 24) & 0xFF) / 255,
        green: CGFloat((rgba >> 16) & 0xFF) / 255,
        blue: CGFloat((rgba >> 8) & 0xFF) / 255,
        alpha: CGFloat(rgba & 0xFF) / 255
      )
    }
  }
}
