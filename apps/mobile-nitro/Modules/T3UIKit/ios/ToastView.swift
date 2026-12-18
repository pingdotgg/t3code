internal import NitroModules
internal import UIKit

/// apps/mobile's swipe-dismissed toast (components/ui/Toast.tsx on iOS): a 28 pt glass capsule
/// with a checkmark, a semibold footnote message and a compact action button, 8 pt above the
/// visible tab bar. Beside the iPhone Duo's rail it ends level with the rail's tabs instead. A
/// sidebar toast stays inside the sidebar column, above its bottom search.
@MainActor
final class ToastView: UIVisualEffectView {
  private static weak var current: ToastView?

  private let onAction: any Callback<(), Void>
  private let onDismiss: any Callback<(), Void>

  static func show(
    in host: UIView, clearingBottomSearch: Bool, message: String, actionTitle: String,
    onAction: any Callback<(), Void>, onDismiss: any Callback<(), Void>
  ) {
    current?.removeFromSuperview()
    let toast = ToastView(
      message: message, actionTitle: actionTitle, onAction: onAction, onDismiss: onDismiss)
    host.addSubview(toast)
    // apps/mobile's deviceType "phone": the Duo and iPad use even 20 pt insets.
    let phone = host.traitCollection.userInterfaceIdiom == .phone && !ComposeTab.isDuoDevice
    let resting = toast.bottomAnchor.constraint(
      equalTo: host.topAnchor, constant: restingBottom(in: host))
    resting.priority = .defaultHigh
    var constraints = [
      toast.leadingAnchor.constraint(
        equalTo: host.safeAreaLayoutGuide.leadingAnchor, constant: phone ? 29 : 20),
      toast.trailingAnchor.constraint(
        equalTo: host.safeAreaLayoutGuide.trailingAnchor, constant: phone ? -23 : -20),
      resting,
    ]
    // iOS 26's glass toolbar (the Duo sidebar's search) floats over the safe area instead of
    // shrinking it; apps/mobile sits the notice 8 pt above that toolbar. The toolbar can live
    // outside the host's hierarchy, so measure it rather than constrain to it.
    if clearingBottomSearch, let toolbarTop = bottomToolbarTop(in: host) {
      constraints.append(
        toast.bottomAnchor.constraint(
          lessThanOrEqualTo: host.topAnchor, constant: toolbarTop - 8))
    }
    NSLayoutConstraint.activate(constraints)
    current = toast
    toast.alpha = 0
    toast.transform = CGAffineTransform(translationX: 0, y: 12)
    UIView.animate(withDuration: 0.25) {
      toast.alpha = 1
      toast.transform = .identity
    }
    UIAccessibility.post(notification: .announcement, argument: message)
  }

  /// The toast's bottom edge in host points: 8 pt above T3's floating tab bar, which the host's
  /// safe area doesn't include, or level with the tab platter beside the iPhone Duo's rail.
  private static func restingBottom(in host: UIView) -> CGFloat {
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      switch host.traitCollection.verticalBarEdge {
      case .leading, .trailing:
        // Where the composer and the Duo list's search field end too.
        return host.bounds.maxY
          - host.edgeInsets(for: .bar(onEdge: UIRectEdge.bottom, extent: 48)).bottom
      default:
        break
      }
    }
    #endif
    let safeBottom = host.bounds.maxY - host.safeAreaInsets.bottom - 8
    guard let barTop = ComposeTab.floatingBarTop(in: host) else { return safeBottom }
    return min(safeBottom, barTop - 8)
  }

  /// Where a visible search capsule in the lower half of the host starts, in host points. UIKit
  /// draws iOS 26 toolbar search outside the navigation controller's `toolbar`, so find the field.
  private static func bottomToolbarTop(in host: UIView) -> CGFloat? {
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

  /// The visible sidebar screen when the window shows a split view's sidebar and no sheet.
  static func sidebarScreenView(over top: UIViewController) -> UIView? {
    top.presentingViewController == nil ? sidebarScreenView(in: top) : nil
  }

  private static func sidebarScreenView(in controller: UIViewController) -> UIView? {
    if let split = controller as? UISplitViewController {
      guard !split.isCollapsed, split.displayMode != .secondaryOnly,
        let primary = split.viewController(for: .primary)
      else { return nil }
      return ((primary as? UINavigationController)?.topViewController ?? primary).viewIfLoaded
    }
    if let tabs = controller as? UITabBarController {
      return tabs.selectedViewController.flatMap(sidebarScreenView(in:))
    }
    for child in controller.children {
      if let found = sidebarScreenView(in: child) { return found }
    }
    return nil
  }

  static func hide() {
    guard let toast = current else { return }
    current = nil
    toast.animateOut(translation: CGPoint(x: 0, y: 12))
  }

  private init(
    message: String, actionTitle: String, onAction: any Callback<(), Void>,
    onDismiss: any Callback<(), Void>
  ) {
    self.onAction = onAction
    self.onDismiss = onDismiss
    super.init(effect: nil)
    if #available(iOS 26.0, *) {
      effect = UIGlassEffect()
    } else {
      effect = UIBlurEffect(style: .systemThickMaterial)
    }
    translatesAutoresizingMaskIntoConstraints = false
    layer.cornerRadius = 28
    layer.cornerCurve = .continuous
    clipsToBounds = true

    let icon = UIImageView(
      image: UIImage(
        systemName: "checkmark.circle",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 20)))
    icon.tintColor = .label
    icon.setContentHuggingPriority(.required, for: .horizontal)

    let label = UILabel()
    label.text = message
    label.font = .systemFont(ofSize: 14, weight: .semibold)
    label.numberOfLines = 0

    // apps/mobile's toast action is a compact secondary Button: neutral fill, label text.
    var configuration = UIButton.Configuration.gray()
    configuration.title = actionTitle
    configuration.cornerStyle = .capsule
    configuration.baseForegroundColor = .label
    configuration.contentInsets = NSDirectionalEdgeInsets(
      top: 0, leading: 17.5, bottom: 0, trailing: 17.5)
    configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer {
      var attributes = $0
      attributes.font = .systemFont(ofSize: 15, weight: .medium)
      return attributes
    }
    let button = UIButton(
      configuration: configuration,
      primaryAction: UIAction { [weak self] _ in
        guard let self else { return }
        self.onAction.callAndForget(())
        if Self.current === self { Self.current = nil }
        self.animateOut(translation: CGPoint(x: 0, y: 12))
      })
    button.setContentHuggingPriority(.required, for: .horizontal)
    button.setContentCompressionResistancePriority(.required, for: .horizontal)
    button.heightAnchor.constraint(greaterThanOrEqualToConstant: 35).isActive = true
    // An empty title is a notice without an action.
    button.isHidden = actionTitle.isEmpty

    let row = UIStackView(arrangedSubviews: [icon, label, button])
    row.axis = .horizontal
    row.alignment = .center
    row.spacing = 12
    row.translatesAutoresizingMaskIntoConstraints = false
    contentView.addSubview(row)
    NSLayoutConstraint.activate([
      row.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 20),
      row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -8),
      row.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 8),
      row.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -8),
      row.heightAnchor.constraint(greaterThanOrEqualToConstant: 35),
    ])
    addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(pan(_:))))
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  @objc private func pan(_ recognizer: UIPanGestureRecognizer) {
    let translation = recognizer.translation(in: superview)
    switch recognizer.state {
    case .changed:
      transform = CGAffineTransform(translationX: translation.x, y: max(0, translation.y))
    case .ended, .cancelled:
      let velocity = recognizer.velocity(in: superview)
      let dismissed =
        abs(translation.x) > bounds.width * 0.3 || translation.y > bounds.height * 0.5
        || abs(velocity.x) > 800 || velocity.y > 600
      guard dismissed else {
        UIView.animate(withDuration: 0.2) { self.transform = .identity }
        return
      }
      if Self.current === self { Self.current = nil }
      onDismiss.callAndForget(())
      animateOut(
        translation: abs(translation.x) > translation.y
          ? CGPoint(x: translation.x.sign == .minus ? -bounds.width : bounds.width, y: 0)
          : CGPoint(x: 0, y: bounds.height))
    default:
      break
    }
  }

  private func animateOut(translation: CGPoint) {
    UIView.animate(
      withDuration: 0.2,
      animations: {
        self.alpha = 0
        self.transform = CGAffineTransform(translationX: translation.x, y: translation.y)
      },
      completion: { _ in self.removeFromSuperview() })
  }
}
