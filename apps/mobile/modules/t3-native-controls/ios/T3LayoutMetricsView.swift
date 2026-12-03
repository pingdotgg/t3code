import ExpoModulesCore
import UIKit

/// Reports geometry in the observing view's coordinate space, including system
/// reservations that safe-area rectangles cannot represent, such as the fold.
final class T3LayoutMetricsView: ExpoView {
  let onMetricsChange = EventDispatcher()
  private var lastMetrics: NSDictionary?
  private var hasHinge: Bool? = false

  // A hinge is a property of the device model, so every view shares the first answer, and the
  // answer is saved for the model. Learning it costs `assumeNoHingeIfSilent`'s wait on a model
  // without a hinge. On a foldable the first hinge update can come later than that wait, so
  // "no hinge" is saved only after the longer wait of `saveNoHingeIfQuiet`.
  private static let hingeModelKey = "T3LayoutMetrics.hingeModel"
  private static let model: String = {
    var info = utsname()
    uname(&info)
    return withUnsafeBytes(of: &info.machine) {
      String(bytes: $0.prefix { $0 != 0 }, encoding: .utf8) ?? ""
    }
  }()
  // Read once and never written. `launchHasHinge` reads it off the main thread.
  private static let savedAtLaunch: Bool? = {
    guard !model.isEmpty else { return nil }
    let saved = UserDefaults.standard.string(forKey: hingeModelKey)
    if saved == "\(model)=1" { return true }
    if saved == "\(model)=0" { return false }
    return nil
  }()
  // Main thread only.
  private static var knownHasHinge: Bool? = savedAtLaunch
  private static var knownHasHingeIsSaved = savedAtLaunch != nil

  /// The hinge answer JS can read before any view exists: false where no hinge API runs, else
  /// the answer saved for this model, or nil on its first launch.
  nonisolated static var launchHasHinge: Bool? {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      return savedAtLaunch
    }
    #endif
    return false
  }

  private static func remember(hasHinge: Bool) {
    guard !model.isEmpty else { return }
    knownHasHinge = hasHinge
    knownHasHingeIsSaved = true
    UserDefaults.standard.set("\(model)=\(hasHinge ? 1 : 0)", forKey: hingeModelKey)
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) { (view: T3LayoutMetricsView, _: UITraitCollection) in
      view.publishMetrics()
    }
    // The hinge and vertical-bar APIs ship in the iOS 27.1 SDK, whose UIKit is 9127.0.85.
    // Xcode 27.0 has Swift 6.4 but the 27.0 SDK (UIKit 9127.0.84), so gate on the SDK.
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      hasHinge = nil
      addInteraction(UIHingeInteraction { [weak self] _, update in
        guard let self, self.window != nil else { return }
        // Capability survives temporary detachment and does not follow the hinge angle.
        let hasHinge = self.hasHinge == true || update.hinge != nil
        guard self.hasHinge != hasHinge else { return }
        self.hasHinge = hasHinge
        if hasHinge, Self.knownHasHinge != true { Self.remember(hasHinge: true) }
        self.publishMetrics()
      })
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (view: T3LayoutMetricsView, _: UITraitCollection) in
        view.publishMetrics()
      }
    }
    #endif
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    lastMetrics = nil
    assumeNoHingeIfSilent()
    saveNoHingeIfQuiet()
    publishMetrics()
  }

  /// UIKit only sends hinge updates on devices that have a hinge. Without this,
  /// an ordinary iPhone never publishes and the navigator never attaches.
  private func assumeNoHingeIfSilent() {
    guard window != nil, hasHinge == nil else { return }
    hasHinge = Self.knownHasHinge
    guard hasHinge == nil else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
      guard let self, self.window != nil, self.hasHinge == nil else { return }
      if Self.knownHasHinge == nil { Self.knownHasHinge = false }
      self.hasHinge = Self.knownHasHinge
      self.publishMetrics()
      self.saveNoHingeIfQuiet()
    }
  }

  /// "No hinge" after the wait above is an assumption. Saved at once, it would start a foldable
  /// as a phone on its next launch if the app exited before the first hinge update. It is saved
  /// when a view that is still attached has seen no update for longer.
  private func saveNoHingeIfQuiet() {
    guard window != nil, hasHinge == false, Self.knownHasHinge == false, !Self.knownHasHingeIsSaved else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
      guard let self, self.window != nil, self.hasHinge == false, !Self.knownHasHingeIsSaved else { return }
      Self.remember(hasHinge: false)
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    publishMetrics()
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    publishMetrics()
  }

  private func publishMetrics() {
    guard let window, bounds.width > 0, bounds.height > 0, let hasHinge else { return }
    if hasHinge {
      T3WorkspaceOrientationSubscriber.allowHingeOrientations(in: window)
    }
    var verticalBarEdge = "none"
    var regions: [[String: Any]] = []
    var bottomBarInset: CGFloat?
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
      switch traitCollection.verticalBarEdge {
      case .leading: verticalBarEdge = rtl ? "right" : "left"
      case .trailing: verticalBarEdge = rtl ? "left" : "right"
      default: break
      }
      // Where UIKit floats a bar as tall as the app's bottom controls, level with its tab bar.
      bottomBarInset = edgeInsets(for: .bar(onEdge: UIRectEdge.bottom, extent: 48)).bottom
      for kind in [UIView.ReservedRegion.Kind.division, .occlusion] {
        for region in reservedRegions(kind: kind) where region.isActive {
          let frame = region.frame.intersection(bounds)
          guard !frame.isNull, !frame.isEmpty else { continue }
          regions.append([
            "kind": kind == .division ? "division" : "occlusion",
            "x": frame.minX, "y": frame.minY,
            "width": frame.width, "height": frame.height,
          ])
        }
      }
    }
    #endif
    var metrics: [String: Any] = [
      "width": bounds.width, "height": bounds.height,
      "hasHinge": hasHinge,
      "horizontalSizeClass": traitCollection.horizontalSizeClass == .regular ? "regular" : "compact",
      "verticalBarEdge": verticalBarEdge,
      "safeArea": [
        "top": safeAreaInsets.top, "bottom": safeAreaInsets.bottom,
        "left": safeAreaInsets.left, "right": safeAreaInsets.right,
      ],
      "reservedRegions": regions,
    ]
    metrics["bottomBarInset"] = bottomBarInset
    let next = metrics as NSDictionary
    guard lastMetrics?.isEqual(next) != true else { return }
    lastMetrics = next
    onMetricsChange(metrics)
  }
}
