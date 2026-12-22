internal import UIKit

/// Where bottom chrome rests on iOS. A screen's safe area includes T3's floating tab bar only on
/// tab roots (ComposeTab.syncTabRootInsets), and never the Duo rail's tab platter or iOS 26 glass
/// search, so views hosted elsewhere (window-level toasts, the composer beside the rail) ask here
/// instead of reading `safeAreaInsets` themselves.
@MainActor
enum BottomChrome {
  /// Apple's iOS 26 bottom bars place their rounded-end centers 52 pt from the sides and bottom
  /// screen edge (48 pt pill at 28 pt; 52 pt pill at 26 pt; 62 pt bar at 21 pt).
  static let concentricBarCornerCenter: CGFloat = 52
  static let concentricPhoneMinInset: CGFloat = 12
  static let concentricPhoneMaxInset: CGFloat = 28

  /// How far above `view`'s bottom edge a resting phone composer sits so its pill follows the
  /// display's bottom corners, or nil on iPad, Duo, landscape, sheets, tab roots, or non-rounded phones.
  static func concentricPhoneLine(in view: UIView, pillRadius: CGFloat = 24) -> CGFloat? {
    guard ComposeTab.currentPosture() == "phone",
      let window = view.window,
      view.safeAreaInsets.bottom > 0,
      view.safeAreaInsets.left == 0,
      view.safeAreaInsets.right == 0,
      abs(view.safeAreaInsets.bottom - window.safeAreaInsets.bottom) < 1
    else { return nil }
    let frameInWindow = view.convert(view.bounds, to: window)
    guard abs(frameInWindow.maxY - window.bounds.maxY) < 1,
      abs(frameInWindow.minX - window.bounds.minX) < 1,
      abs(frameInWindow.maxX - window.bounds.maxX) < 1
    else { return nil }
    return min(
      max(concentricBarCornerCenter - pillRadius, concentricPhoneMinInset),
      concentricPhoneMaxInset)
  }

  /// How far above `view`'s bottom edge the iPhone Duo rail's tab platter ends, or nil without the
  /// rail. Bottom chrome beside the rail ends level with it, as UIKit's own bottom bars do.
  static func railLine(in view: UIView) -> CGFloat? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      switch view.traitCollection.verticalBarEdge {
      case .leading, .trailing:
        return view.edgeInsets(for: .bar(onEdge: UIRectEdge.bottom, extent: 48)).bottom
      default:
        break
      }
    }
    #endif
    return nil
  }

  /// The y in `host` where a floating element's bottom edge rests: level with the rail's tabs, or
  /// `gap` above the highest of the host's safe area, the floating tab bar and, when asked, a
  /// glass bottom search over the host.
  static func restingLine(in host: UIView, gap: CGFloat = 8, clearingSearch: Bool = false)
    -> CGFloat
  {
    if let rail = railLine(in: host) { return host.bounds.maxY - rail }
    var line = host.bounds.maxY - host.safeAreaInsets.bottom
    if let barTop = ComposeTab.floatingBarTop(in: host) { line = min(line, barTop) }
    if clearingSearch, let searchTop = searchTop(in: host) { line = min(line, searchTop) }
    return line - gap
  }

  /// Where a visible search capsule in the lower half of the host starts, in host points. UIKit
  /// draws iOS 26 toolbar search outside the navigation controller's `toolbar`, so find the field.
  private static func searchTop(in host: UIView) -> CGFloat? {
    guard let window = host.window else { return nil }
    var top: CGFloat?
    func visit(_ view: UIView) {
      guard !view.isHidden, view.alpha > 0.01 else { return }
      if view is UISearchTextField {
        // The field is centered in the toolbar's 48 pt glass capsule (apps/mobile's
        // WORKSPACE_TOOLBAR.height), whose container views are not capsule-sized.
        let frame = view.convert(view.bounds, to: host)
        let capsuleTop = frame.midY - 24
        if frame.height > 0, frame.midX > 0, frame.midX < host.bounds.width,
          capsuleTop > host.bounds.midY, capsuleTop < host.bounds.maxY
        {
          top = min(top ?? capsuleTop, capsuleTop)
        }
      }
      view.subviews.forEach(visit)
    }
    visit(window)
    return top
  }
}
