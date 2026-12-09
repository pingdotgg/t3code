import UIKit

final class ReviewListBar: UIScrollView {
    private var buttons: [UIButton] = []
    private var arrows: [UIButton] = []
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
        arrows.forEach { $0.removeFromSuperview() }
        arrows.removeAll(keepingCapacity: true)
        let step: CGFloat = width - 16 >= 3 * 44 ? 44 : 0
        let limit = min(width - 16 - 2 * step, traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? width : 220)
        var page: CGFloat = 0, x: CGFloat = 8
        for (index, button) in buttons.enumerated() {
            let size = min(limit, max(44, button.intrinsicContentSize.width.rounded(.up)))
            let trailing = index + 1 < buttons.count ? step : 0
            if x + size + trailing > width - 8 {
                if step > 0 {
                    let edge = (page + 1) * width
                    addArrow(at: edge - step, to: edge, forward: true)
                    addArrow(at: edge, to: page * width, forward: false)
                }
                page += 1
                x = 8 + step
            }
            button.frame = CGRect(x: page * width + x, y: 0, width: size, height: bounds.height)
            x += size
        }
        contentSize = CGSize(width: (page + 1) * width, height: bounds.height)
        if rtl {
            for button in buttons + arrows { button.frame.origin.x = contentSize.width - button.frame.maxX }
        }
        let target = min(page, max(0, oldPage))
        contentOffset = CGPoint(x: (rtl ? page - target : target) * width, y: 0)
    }

    private func addArrow(at x: CGFloat, to target: CGFloat, forward: Bool) {
        let button = UIButton(type: .system)
        button.accessibilityLabel = forward ? String(localized: "Next filters") : String(localized: "Previous filters")
        button.setPreferredSymbolConfiguration(UIImage.SymbolConfiguration(pointSize: 16), forImageIn: .normal)
        button.setImage(UIImage(systemName: forward ? "chevron.forward" : "chevron.backward"), for: .normal)
        button.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
            let offset = rtl ? contentSize.width - pageWidth - target : target
            let voiceOver = UIAccessibility.isVoiceOverRunning
            setContentOffset(CGPoint(x: offset, y: 0), animated: !voiceOver && !UIAccessibility.isReduceMotionEnabled)
            if voiceOver {
                let first = buttons.first { self.bounds.contains($0.frame) }
                UIAccessibility.post(notification: .layoutChanged, argument: first)
            }
        }, for: .touchUpInside)
        button.frame = CGRect(x: x, y: 0, width: 44, height: bounds.height)
        button.tintColor = .secondaryLabel
        addSubview(button)
        arrows.append(button)
    }

    func showFirstPage() {
        pageWidth = 0
        setNeedsLayout()
    }
}
