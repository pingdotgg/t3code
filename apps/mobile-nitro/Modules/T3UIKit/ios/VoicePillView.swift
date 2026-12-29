internal import NitroModules
internal import UIKit

/// Floating right-edge dictation pill above tabs, navigation bars, and sheets (matching RN's
/// `GlobalVoiceInputControl`). Lazily created only when dictation continues away from its composer.
@MainActor
final class VoicePillView: UIVisualEffectView {
  private static weak var current: VoicePillView?

  private var onCancel: (any Callback<(), Void>)?
  private var onStop: (any Callback<(), Void>)?
  private var onRetry: (any Callback<(), Void>)?
  private var onShare: (any Callback<(), Void>)?
  private var expanded = false
  private var phase = "idle"
  private var retryable = false

  private var widthConstraint: NSLayoutConstraint?

  private let collapsedContainer = UIButton(type: .system)
  private let collapsedDot = UIView()
  private let collapsedTimeLabel = UILabel()
  private let collapsedSpinner = UIActivityIndicatorView(style: .medium)
  private let collapsedErrorIcon = UIImageView()

  private let expandedStack = UIStackView()
  private let cancelButton = UIButton(type: .system)
  private let titleButton = UIButton(type: .system)
  private let expandedTimeLabel = UILabel()
  private let stopButton = UIButton(type: .system)
  private let retryButton = UIButton(type: .system)
  private let shareButton = UIButton(type: .system)
  private let expandedSpinner = UIActivityIndicatorView(style: .medium)

  static func show(
    in host: UIView,
    phase: String,
    label: String,
    statusLabel: String,
    elapsedText: String,
    retryable: Bool,
    shareLabel: String,
    onCancel: any Callback<(), Void>,
    onStop: any Callback<(), Void>,
    onRetry: any Callback<(), Void>,
    onShare: any Callback<(), Void>
  ) {
    let pill: VoicePillView
    if let existing = current, existing.superview === host {
      pill = existing
    } else {
      current?.removeFromSuperview()
      pill = VoicePillView()
      host.addSubview(pill)
      let width = pill.widthAnchor.constraint(equalToConstant: 68)
      pill.widthConstraint = width
      NSLayoutConstraint.activate([
        width,
        pill.heightAnchor.constraint(equalToConstant: 36),
        pill.trailingAnchor.constraint(equalTo: host.safeAreaLayoutGuide.trailingAnchor),
        pill.bottomAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor, constant: -76),
      ])
      current = pill
      pill.alpha = 0
      UIView.animate(withDuration: 0.18) { pill.alpha = 1 }
    }
    pill.update(
      phase: phase,
      label: label,
      statusLabel: statusLabel,
      elapsedText: elapsedText,
      retryable: retryable,
      shareLabel: shareLabel,
      onCancel: onCancel,
      onStop: onStop,
      onRetry: onRetry,
      onShare: onShare)
  }

  static func hide() {
    guard let pill = current else { return }
    current = nil
    UIView.animate(
      withDuration: 0.16,
      animations: { pill.alpha = 0 },
      completion: { _ in pill.removeFromSuperview() })
  }

  private init() {
    super.init(effect: nil)
    if #available(iOS 26.0, *) {
      effect = UIGlassEffect()
    } else {
      effect = UIBlurEffect(style: .systemChromeMaterial)
    }
    translatesAutoresizingMaskIntoConstraints = false
    layer.cornerRadius = 18
    layer.cornerCurve = .continuous
    layer.maskedCorners = [.layerMinXMinYCorner, .layerMinXMaxYCorner]
    clipsToBounds = true
    layer.borderWidth = 0.5
    layer.borderColor = UIColor.separator.cgColor

    setupCollapsed()
    setupExpanded()
    applyExpanded(animated: false)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func setupCollapsed() {
    collapsedContainer.translatesAutoresizingMaskIntoConstraints = false
    collapsedContainer.addAction(UIAction { [weak self] _ in
      self?.setExpanded(true)
    }, for: .touchUpInside)

    collapsedDot.translatesAutoresizingMaskIntoConstraints = false
    collapsedDot.backgroundColor = .systemRed
    collapsedDot.layer.cornerRadius = 4
    collapsedDot.isUserInteractionEnabled = false

    collapsedTimeLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
    collapsedTimeLabel.textColor = .label
    collapsedTimeLabel.isUserInteractionEnabled = false

    collapsedSpinner.transform = CGAffineTransform(scaleX: 0.75, y: 0.75)
    collapsedSpinner.isUserInteractionEnabled = false

    collapsedErrorIcon.image = UIImage(
      systemName: "exclamationmark.circle",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .medium))
    collapsedErrorIcon.tintColor = .systemRed
    collapsedErrorIcon.isUserInteractionEnabled = false

    let stack = UIStackView(arrangedSubviews: [
      collapsedDot, collapsedTimeLabel, collapsedSpinner, collapsedErrorIcon,
    ])
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 6
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.isUserInteractionEnabled = false

    collapsedContainer.addSubview(stack)
    contentView.addSubview(collapsedContainer)
    NSLayoutConstraint.activate([
      collapsedDot.widthAnchor.constraint(equalToConstant: 8),
      collapsedDot.heightAnchor.constraint(equalToConstant: 8),
      collapsedContainer.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
      collapsedContainer.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
      collapsedContainer.topAnchor.constraint(equalTo: contentView.topAnchor),
      collapsedContainer.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
      stack.centerXAnchor.constraint(equalTo: collapsedContainer.centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: collapsedContainer.centerYAnchor),
    ])
  }

  private func setupExpanded() {
    expandedStack.axis = .horizontal
    expandedStack.alignment = .center
    expandedStack.spacing = 6
    expandedStack.translatesAutoresizingMaskIntoConstraints = false

    cancelButton.setImage(
      UIImage(
        systemName: "xmark",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold)),
      for: .normal)
    cancelButton.tintColor = .secondaryLabel
    cancelButton.addAction(UIAction { [weak self] _ in
      self?.onCancel?.callAndForget(())
    }, for: .touchUpInside)

    titleButton.contentHorizontalAlignment = .leading
    titleButton.titleLabel?.font = .systemFont(ofSize: 12, weight: .medium)
    titleButton.titleLabel?.lineBreakMode = .byTruncatingTail
    titleButton.addAction(UIAction { [weak self] _ in
      self?.setExpanded(false)
    }, for: .touchUpInside)

    expandedTimeLabel.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
    expandedTimeLabel.textColor = .secondaryLabel
    expandedTimeLabel.setContentHuggingPriority(.required, for: .horizontal)

    var stopConfig = UIButton.Configuration.filled()
    stopConfig.baseBackgroundColor = ComposeTab.primaryTintColor
    stopConfig.baseForegroundColor = .white
    stopConfig.image = UIImage(
      systemName: "checkmark",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
    stopConfig.cornerStyle = .capsule
    stopConfig.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 6, bottom: 5, trailing: 6)
    stopButton.configuration = stopConfig
    stopButton.addAction(UIAction { [weak self] _ in
      self?.onStop?.callAndForget(())
    }, for: .touchUpInside)

    retryButton.setImage(
      UIImage(
        systemName: "mic",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .medium)),
      for: .normal)
    retryButton.tintColor = .label
    retryButton.addAction(UIAction { [weak self] _ in
      self?.onRetry?.callAndForget(())
    }, for: .touchUpInside)

    shareButton.setImage(
      UIImage(
        systemName: "square.and.arrow.up",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .medium)),
      for: .normal)
    shareButton.tintColor = .label
    shareButton.addAction(UIAction { [weak self] _ in
      self?.onShare?.callAndForget(())
    }, for: .touchUpInside)

    expandedSpinner.transform = CGAffineTransform(scaleX: 0.75, y: 0.75)

    for view in [
      cancelButton, titleButton, expandedTimeLabel, stopButton, retryButton, shareButton, expandedSpinner,
    ] {
      expandedStack.addArrangedSubview(view)
    }
    contentView.addSubview(expandedStack)
    NSLayoutConstraint.activate([
      cancelButton.widthAnchor.constraint(equalToConstant: 28),
      cancelButton.heightAnchor.constraint(equalToConstant: 28),
      retryButton.widthAnchor.constraint(equalToConstant: 28),
      retryButton.heightAnchor.constraint(equalToConstant: 28),
      shareButton.widthAnchor.constraint(equalToConstant: 28),
      shareButton.heightAnchor.constraint(equalToConstant: 28),
      expandedStack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 6),
      expandedStack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -8),
      expandedStack.topAnchor.constraint(equalTo: contentView.topAnchor),
      expandedStack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
    ])
  }

  private func update(
    phase: String,
    label: String,
    statusLabel: String,
    elapsedText: String,
    retryable: Bool,
    shareLabel: String,
    onCancel: any Callback<(), Void>,
    onStop: any Callback<(), Void>,
    onRetry: any Callback<(), Void>,
    onShare: any Callback<(), Void>
  ) {
    self.phase = phase
    self.retryable = retryable
    self.onCancel = onCancel
    self.onStop = onStop
    self.onRetry = onRetry
    self.onShare = onShare

    let isRecording = phase == "recording"
    let isError = phase == "error"
    let isBusy = !isRecording && !isError

    collapsedDot.isHidden = !isRecording
    collapsedTimeLabel.isHidden = !isRecording
    collapsedTimeLabel.text = elapsedText
    collapsedErrorIcon.isHidden = !isError
    collapsedSpinner.isHidden = !isBusy
    if isBusy { collapsedSpinner.startAnimating() } else { collapsedSpinner.stopAnimating() }

    titleButton.setTitle(isError ? statusLabel : label, for: .normal)
    titleButton.setTitleColor(isError ? .systemRed : .label, for: .normal)
    expandedTimeLabel.text = elapsedText
    expandedTimeLabel.isHidden = !isRecording
    stopButton.isHidden = !isRecording
    retryButton.isHidden = !(isError && retryable)
    shareButton.isHidden = !isError || shareLabel.isEmpty
    shareButton.accessibilityLabel = shareLabel
    expandedSpinner.isHidden = !isBusy
    if isBusy { expandedSpinner.startAnimating() } else { expandedSpinner.stopAnimating() }

    collapsedContainer.accessibilityLabel = "\(statusLabel), \(label)"
  }

  private func setExpanded(_ next: Bool) {
    guard expanded != next else { return }
    expanded = next
    applyExpanded(animated: true)
  }

  private func applyExpanded(animated: Bool) {
    let hostWidth = superview?.bounds.width ?? 360
    let targetWidth: CGFloat = expanded ? min(hostWidth - 32, 280) : 68
    widthConstraint?.constant = targetWidth
    let apply = {
      self.collapsedContainer.alpha = self.expanded ? 0 : 1
      self.expandedStack.alpha = self.expanded ? 1 : 0
      self.superview?.layoutIfNeeded()
    }
    collapsedContainer.isUserInteractionEnabled = !expanded
    expandedStack.isUserInteractionEnabled = expanded
    if animated {
      UIView.animate(withDuration: 0.24, delay: 0, options: [.curveEaseOut], animations: apply)
    } else {
      apply()
    }
  }
}
