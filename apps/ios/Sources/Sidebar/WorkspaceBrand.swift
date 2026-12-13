import UIKit

// Use the same mark and “Code” lockup as the mobile workspace title.
@MainActor enum WorkspaceBrand {
    static func title(size: CGFloat) -> NSAttributedString {
        let font = UIFont.systemFont(ofSize: size, weight: .semibold)
        let mark = NSTextAttachment()
        mark.image = UIImage(named: "T3Mark")?.withTintColor(.label, renderingMode: .alwaysOriginal)
        let height = font.capHeight
        mark.bounds = CGRect(x: 0, y: 0, width: height * 1.657, height: height)
        let text = NSMutableAttributedString(attachment: mark)
        text.append(NSAttributedString(string: " Code", attributes: [.font: font, .foregroundColor: UIColor.label]))
        return text
    }

    static func menu(scope: String, actions: @escaping () -> [UIMenuElement]) -> UIBarButtonItem {
        let button = UIButton(type: .system)
        var config = UIButton.Configuration.plain()
        config.attributedTitle = AttributedString(buttonTitle: title(size: 21))
        let font = UIFontMetrics(forTextStyle: .caption1).scaledFont(for: .systemFont(ofSize: 12), maximumPointSize: 15)
        config.attributedSubtitle = AttributedString(scope, attributes: AttributeContainer()
            .font(font).foregroundColor(UIColor.secondaryLabel))
        config.titleAlignment = .leading
        config.subtitleLineBreakMode = .byTruncatingMiddle
        config.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold))
        config.imagePlacement = .trailing
        config.imagePadding = 7
        config.baseForegroundColor = .secondaryLabel
        config.contentInsets = .init(top: 1, leading: 5, bottom: 1, trailing: 2)
        button.configuration = config
        button.accessibilityLabel = "T3 Code, " + scope
        button.largeContentTitle = scope
        button.showsLargeContentViewer = true
        button.accessibilityIdentifier = "sidebar.workspace"
        button.showsMenuAsPrimaryAction = true
        button.menu = UIMenu(children: [UIDeferredMenuElement.uncached { complete in
            complete(ReadAloud.controls(before: actions()))
        }])
        button.widthAnchor.constraint(lessThanOrEqualToConstant: 168).isActive = true
        button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        let item = UIBarButtonItem(customView: button)
        if #available(iOS 26, *) { item.hidesSharedBackground = true }
        return item
    }

    static func compose(_ action: @escaping () -> Void) -> UIBarButtonItem {
        let compose = UIAction(title: String(localized: "New thread"), image: UIImage(named: "t3-square-pen")) { _ in action() }
        let item = UIBarButtonItem(primaryAction: compose)
        item.accessibilityIdentifier = "sidebar.compose"
        item.accessibilityLabel = compose.title
        return item
    }
}
