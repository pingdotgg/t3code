internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridAccessibilityHiddenView: HybridAccessibilityHiddenViewSpec {
  typealias AllowedChildrenType = any View

  let view = UIView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  override init() throws {
    try super.init()
    view.accessibilityElementsHidden = true
  }
}
