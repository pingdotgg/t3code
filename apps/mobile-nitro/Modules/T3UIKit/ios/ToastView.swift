internal import NitroModules
internal import UIKit

/// apps/mobile's swipe-dismissed toast (components/ui/Toast.tsx on iOS): a 28 pt glass capsule
/// with a checkmark, a semibold footnote message and a compact action button, 8 pt above the
/// host screen's bottom safe area, which already clears the tab bar.
@MainActor
final class ToastView: UIVisualEffectView {
  private static weak var current: ToastView?

  private let onAction: any Callback<(), Void>
  private let onDismiss: any Callback<(), Void>

  static func show(
    in host: UIView, message: String, actionTitle: String, onAction: any Callback<(), Void>,
    onDismiss: any Callback<(), Void>
  ) {
    current?.removeFromSuperview()
    let toast = ToastView(
      message: message, actionTitle: actionTitle, onAction: onAction, onDismiss: onDismiss)
    host.addSubview(toast)
    let phone = host.traitCollection.userInterfaceIdiom == .phone
    NSLayoutConstraint.activate([
      toast.leadingAnchor.constraint(
        equalTo: host.safeAreaLayoutGuide.leadingAnchor, constant: phone ? 29 : 20),
      toast.trailingAnchor.constraint(
        equalTo: host.safeAreaLayoutGuide.trailingAnchor, constant: phone ? -23 : -20),
      toast.bottomAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -8),
    ])
    current = toast
    toast.alpha = 0
    toast.transform = CGAffineTransform(translationX: 0, y: 12)
    UIView.animate(withDuration: 0.25) {
      toast.alpha = 1
      toast.transform = .identity
    }
    UIAccessibility.post(notification: .announcement, argument: message)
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

    // apps/mobile's toast action is a secondary Button: neutral fill, label text.
    var configuration = UIButton.Configuration.gray()
    configuration.baseForegroundColor = .label
    configuration.title = actionTitle
    configuration.cornerStyle = .capsule
    configuration.buttonSize = .small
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
      row.heightAnchor.constraint(greaterThanOrEqualToConstant: 40),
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
