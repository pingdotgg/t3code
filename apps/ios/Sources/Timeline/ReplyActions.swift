import UIKit

final class ReplyActions: UIView {
    private(set) var revision: UInt64?
    private let time = UILabel()
    private(set) var timestamp: String?
    private var controls: [UIButton] = []
    private var actions: [UIAction] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        time.font = .preferredFont(forTextStyle: .caption1)
        time.adjustsFontForContentSizeCategory = true
        time.textColor = .ink(light: 0x53535b, dark: 0xb0b0b8)
        addSubview(time)
    }

    required init?(coder: NSCoder) { nil }

    func clear() {
        for (button, action) in zip(controls, actions) {
            button.removeAction(action, for: .touchUpInside)
            button.isHidden = true
        }
        actions.removeAll()
        time.text = nil
        timestamp = nil
        revision = nil
        isHidden = true
    }

    func show(_ item: TimelineItem, actions: [UIAction]) {
        clear()
        revision = item.revision
        let date = item.raw["updatedAt"].workspaceDate ?? item.createdAt
        time.text = date?.formatted(date: .omitted, time: .shortened)
        timestamp = date?.formatted(date: .omitted, time: .standard)
        self.actions = actions
        while controls.count < actions.count {
            let button = UIButton(type: .system)
            button.setPreferredSymbolConfiguration(.init(pointSize: 15, weight: .medium), forImageIn: .normal)
            button.tintColor = .secondaryLabel
            addSubview(button)
            controls.append(button)
        }
        for (button, action) in zip(controls, actions) {
            button.accessibilityLabel = timestamp.map { action.title + ", " + $0 } ?? action.title
            button.setImage(action.image, for: .normal)
            button.addAction(action, for: .touchUpInside)
            button.isHidden = false
        }
        isHidden = false
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
        var edge: CGFloat = 0
        for button in controls where !button.isHidden {
            button.frame = CGRect(x: rtl ? bounds.width - edge - 44 : edge, y: 0, width: 44, height: bounds.height)
            edge += 44
        }
        let width = max(0, bounds.width - edge - 6)
        time.isHidden = time.intrinsicContentSize.width > width
        time.frame = CGRect(x: rtl ? 0 : edge + 6, y: 0, width: width, height: bounds.height)
    }
}
