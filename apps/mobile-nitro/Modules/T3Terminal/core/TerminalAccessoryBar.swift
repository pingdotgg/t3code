internal import Foundation
internal import UIKit

/// apps/mobile's terminal toolbar over the keyboard (arrows, esc, modifiers, tab, clear, symbols,
/// then paste and dismiss), as the input field's `inputAccessoryView` so it rides the keyboard.
/// JS owns what each key does; the bar only draws the items and reports taps.
final class TerminalAccessoryBar: UIView {
  struct Item: Decodable, Equatable {
    let key: String
    let label: String?
    let systemImage: String?
    let accessibilityLabel: String?
    let active: Bool?
    /// Pinned after the scrolling keys, like apps/mobile's paste and dismiss buttons.
    let trailing: Bool?
  }

  // apps/mobile: a 44pt (48 on Android) row, 4pt of vertical padding and a hairline border.
  private static let rowHeight: CGFloat = 44
  private static let verticalPadding: CGFloat = 4
  static let height = rowHeight + verticalPadding * 2 + 1

  var onAction: ((String) -> Void)?

  private let border = UIView()
  private let scrollView = UIScrollView()
  private let keys = UIStackView()
  private let trailingKeys = UIStackView()
  private var items: [Item] = []

  static func decode(_ json: String) -> [Item] {
    guard !json.isEmpty, let data = json.data(using: .utf8) else { return [] }
    return (try? JSONDecoder().decode([Item].self, from: data)) ?? []
  }

  init() {
    super.init(frame: CGRect(x: 0, y: 0, width: 0, height: Self.height))
    autoresizingMask = .flexibleWidth

    border.backgroundColor = .separator
    border.translatesAutoresizingMaskIntoConstraints = false
    addSubview(border)

    scrollView.showsHorizontalScrollIndicator = false
    scrollView.alwaysBounceHorizontal = true
    scrollView.translatesAutoresizingMaskIntoConstraints = false
    addSubview(scrollView)

    for stack in [keys, trailingKeys] {
      stack.axis = .horizontal
      stack.spacing = 6
      stack.alignment = .center
      stack.translatesAutoresizingMaskIntoConstraints = false
    }
    scrollView.addSubview(keys)
    addSubview(trailingKeys)

    NSLayoutConstraint.activate([
      border.topAnchor.constraint(equalTo: topAnchor),
      border.leadingAnchor.constraint(equalTo: leadingAnchor),
      border.trailingAnchor.constraint(equalTo: trailingAnchor),
      border.heightAnchor.constraint(equalToConstant: 1 / max(UITraitCollection.current.displayScale, 1)),

      scrollView.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor, constant: 8),
      scrollView.topAnchor.constraint(equalTo: topAnchor, constant: 1 + Self.verticalPadding),
      scrollView.heightAnchor.constraint(equalToConstant: Self.rowHeight),
      scrollView.trailingAnchor.constraint(equalTo: trailingKeys.leadingAnchor, constant: -6),

      keys.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
      keys.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor, constant: -2),
      keys.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
      keys.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
      keys.heightAnchor.constraint(equalTo: scrollView.frameLayoutGuide.heightAnchor),

      trailingKeys.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -8),
      trailingKeys.centerYAnchor.constraint(equalTo: scrollView.centerYAnchor),
    ])
  }

  required init?(coder: NSCoder) {
    return nil
  }

  override var intrinsicContentSize: CGSize {
    CGSize(width: UIView.noIntrinsicMetric, height: Self.height)
  }

  func update(items next: [Item]) {
    guard next != items else { return }
    items = next
    for stack in [keys, trailingKeys] {
      stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
    }
    for item in next {
      let button = makeButton(item)
      (item.trailing == true ? trailingKeys : keys).addArrangedSubview(button)
    }
  }

  private static let primary = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x34 / 255.0, green: 0x6b / 255.0, blue: 0xf1 / 255.0, alpha: 1)
      : UIColor(red: 0x1b / 255.0, green: 0x4e / 255.0, blue: 0xd8 / 255.0, alpha: 1)
  }

  private func makeButton(_ item: Item) -> UIButton {
    let active = item.active == true
    // apps/mobile's latched key is a solid bg-primary capsule (#1b4ed8 / #346bf1).
    var configuration: UIButton.Configuration = active ? .filled() : .gray()
    configuration.cornerStyle = .capsule
    if active { configuration.baseBackgroundColor = Self.primary }
    configuration.baseForegroundColor = active ? .white : .label
    if let systemImage = item.systemImage {
      configuration.image = UIImage(
        systemName: systemImage,
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .medium))
    }
    if let label = item.label {
      var title = AttributedString(label)
      title.font = UIFont.monospacedSystemFont(ofSize: 14, weight: .semibold)
      configuration.attributedTitle = title
    }
    configuration.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12)
    let key = item.key
    let button = UIButton(
      configuration: configuration,
      primaryAction: UIAction { [weak self] _ in self?.onAction?(key) })
    button.accessibilityLabel = item.accessibilityLabel ?? item.label
    button.accessibilityTraits = active ? [.button, .selected] : .button
    let minimumWidth: CGFloat = (item.label?.count ?? 1) > 1 ? 56 : 44
    // Keys keep their own width; the scrolling stack would otherwise stretch them.
    button.setContentHuggingPriority(.required, for: .horizontal)
    NSLayoutConstraint.activate([
      button.widthAnchor.constraint(greaterThanOrEqualToConstant: minimumWidth),
      button.heightAnchor.constraint(equalToConstant: 36),
    ])
    return button
  }
}
