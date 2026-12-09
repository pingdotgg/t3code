import UIKit

final class ReviewListBar: UIScrollView {
    private var buttons: [UIButton] = []
    private var pageWidth: CGFloat = 0
    private var needsPages = true

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: 0, height: 48))
        isPagingEnabled = true
        contentInsetAdjustmentBehavior = .never
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitLayoutDirection.self]) {
            (bar: ReviewListBar, _) in
            bar.needsPages = true
            bar.setNeedsLayout()
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    func show(_ elements: [UIMenuElement]) {
        buttons.forEach { $0.removeFromSuperview() }
        buttons = elements.map { element in
            let menu = element as? UIMenu
            var config = UIButton.Configuration.plain()
            config.title = element.subtitle ?? element.title
            config.titleTextAttributesTransformer = .init { incoming in
                var result = incoming
                result.font = .preferredFont(forTextStyle: .subheadline)
                return result
            }
            config.titleLineBreakMode = .byTruncatingTail
            config.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10))
            config.imagePlacement = .trailing
            config.imagePadding = 4
            config.contentInsets = .init(top: 0, leading: 6, bottom: 0, trailing: 6)
            let button = UIButton(configuration: config)
            button.accessibilityLabel = element.title
            button.accessibilityValue = element.subtitle
            if let menu {
                button.menu = menu
                button.showsMenuAsPrimaryAction = true
            } else if let action = element as? UIAction {
                button.addAction(action, for: .touchUpInside)
            }
            addSubview(button)
            return button
        }
        needsPages = true
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let width = bounds.width
        guard width > 16, needsPages || width != pageWidth else { return }
        needsPages = false
        let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
        let leading = rtl ? contentSize.width - pageWidth - contentOffset.x : contentOffset.x
        let oldPage = pageWidth > 0 ? (leading / pageWidth).rounded() : 0
        pageWidth = width
        // Snap between complete groups of filters. A saved name can be much wider than “Views”.
        var page: CGFloat = 0, x: CGFloat = 8
        for button in buttons {
            let size = min(width - 16, 220, max(44, button.intrinsicContentSize.width.rounded(.up)))
            if x + size > width - 8 {
                page += 1
                x = 8
            }
            button.frame = CGRect(x: page * width + x, y: 0, width: size, height: bounds.height)
            x += size
        }
        contentSize = CGSize(width: (page + 1) * width, height: bounds.height)
        if rtl {
            for button in buttons { button.frame.origin.x = contentSize.width - button.frame.maxX }
        }
        let target = min(page, max(0, oldPage))
        contentOffset = CGPoint(x: (rtl ? page - target : target) * width, y: 0)
    }

    func showFirstPage() {
        pageWidth = 0
        setNeedsLayout()
    }
}
