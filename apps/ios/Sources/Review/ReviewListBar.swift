import UIKit

final class ReviewListBar: UIScrollView {
    private let stack = UIStackView()

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: 0, height: 48))
        showsHorizontalScrollIndicator = false
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: contentLayoutGuide.leadingAnchor, constant: 8),
            stack.trailingAnchor.constraint(equalTo: contentLayoutGuide.trailingAnchor, constant: -8),
            stack.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: contentLayoutGuide.bottomAnchor),
            stack.heightAnchor.constraint(equalTo: frameLayoutGuide.heightAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    func show(_ elements: [UIMenuElement]) {
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        for element in elements {
            let menu = element as? UIMenu
            var config = UIButton.Configuration.plain()
            config.title = element.subtitle ?? element.title
            config.titleLineBreakMode = .byTruncatingTail
            config.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10))
            config.imagePlacement = .trailing
            config.imagePadding = 5
            config.contentInsets = .init(top: 0, leading: 8, bottom: 0, trailing: 8)
            let button = UIButton(configuration: config)
            button.accessibilityLabel = element.title
            button.accessibilityValue = element.subtitle
            if let menu {
                button.menu = menu
                button.showsMenuAsPrimaryAction = true
            } else if let action = element as? UIAction {
                button.addAction(action, for: .touchUpInside)
            }
            button.widthAnchor.constraint(lessThanOrEqualToConstant: 220).isActive = true
            stack.addArrangedSubview(button)
        }
    }
}
