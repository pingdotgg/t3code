import UIKit

extension SidebarList {
    func name(for group: Group) -> String {
        switch group {
        case .drafts: String(localized: "Drafts")
        case .attention: String(localized: "Needs attention")
        case .pinned: String(localized: "Pinned")
        case .active: String(localized: "Threads")
        case .working: String(localized: "Working")
        case .snoozed: String(localized: "Snoozed")
        case .settled: String(localized: "Settled")
        case .project, .repository: groupNames[group] ?? String(localized: "Unknown project")
        }
    }
}

extension SidebarList.State {
    var appearance: (symbol: String?, color: UIColor, label: String?) {
        switch self {
        case .attention: ("exclamationmark.bubble.fill", .warningInk, String(localized: "Needs attention"))
        case .working: ("progress.indicator", .additionInk, String(localized: "Working"))
        case .failed: ("exclamationmark.triangle", .deletionInk, String(localized: "Failed"))
        case .snoozed: ("moon", .systemIndigo, String(localized: "Snoozed"))
        case .unread: ("circle.fill", .systemBlue, String(localized: "Unread"))
        case .pinned: ("pin.fill", .secondaryLabel, String(localized: "Pinned"))
        case .settled: ("checkmark", .secondaryLabel, String(localized: "Settled"))
        case .archived: ("archivebox", .secondaryLabel, String(localized: "Archived"))
        case .draft: ("square.and.pencil", .secondaryLabel, nil)
        case .idle: (nil, .secondaryLabel, nil)
        }
    }
}

final class SidebarCell: UITableViewCell {
    private let timestamp = UILabel()
    private(set) var pressureID: MachineInbox.ID?
    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .appBackground
        timestamp.textColor = .secondaryLabel
        timestamp.font = .preferredFont(forTextStyle: .caption1)
        timestamp.adjustsFontForContentSizeCategory = true
        let selected = UIView(frame: bounds)
        let highlight = UIView(frame: selected.bounds.insetBy(dx: 8, dy: 1))
        highlight.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        highlight.backgroundColor = .secondarySystemFill
        highlight.layer.cornerRadius = 11
        highlight.layer.cornerCurve = .continuous
        selected.addSubview(highlight)
        selectedBackgroundView = selected
        isAccessibilityElement = true
    }

    required init?(coder: NSCoder) { fatalError() }

    func show(_ label: SidebarList.Label, id: MachineInbox.ID? = nil, suffix: String? = nil) {
        pressureID = id
        accessibilityCustomActions = nil
        accessibilityValue = nil
        let largeText = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
        let appearance = label.state.appearance
        var content = UIListContentConfiguration.subtitleCell()
        content.text = label.title
        content.textProperties.font = UIFontMetrics(forTextStyle: .body).scaledFont(
            for: .systemFont(ofSize: 16, weight: label.unread ? .semibold : .regular), compatibleWith: traitCollection)
        content.textProperties.numberOfLines = largeText ? 0 : (label.wrapTitle ? 2 : 1)
        let separate = largeText || label.duplicateName ? label.machine : nil
        let detail = separate == nil ? label.detail : label.metadata
        content.secondaryText = detail.isEmpty ? nil : detail
        content.secondaryTextProperties.font = .preferredFont(forTextStyle: .footnote, compatibleWith: traitCollection)
        content.secondaryTextProperties.color = .secondaryLabel
        content.secondaryTextProperties.numberOfLines = largeText ? 2 : 1
        content.image = appearance.symbol.flatMap { UIImage(systemName: $0) }
        content.imageProperties.tintColor = appearance.color
        content.imageProperties.preferredSymbolConfiguration = .init(pointSize: appearance.symbol == "circle.fill" ? 7 : 13)
        content.imageProperties.reservedLayoutSize = CGSize(width: 16, height: 0)
        content.imageToTextPadding = 8
        content.textToSecondaryTextVerticalPadding = 3
        let vertical: CGFloat = label.detail.isEmpty ? 13 : 9
        content.directionalLayoutMargins = .init(top: vertical, leading: appearance.symbol == nil ? 44 : 16, bottom: vertical, trailing: 8)
        let date = label.date.map { date in
            if label.state == .snoozed, date >= SidebarSnooze.indefinite { return "∞" }
            if Calendar.current.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
            return date.formatted(.dateTime.month(.abbreviated).day())
        }
        if label.arranged != nil {
            timestamp.text = nil
            accessoryView = nil
        } else if largeText {
            let parts = label.machine == nil ? [date, content.secondaryText] : [content.secondaryText, date]
            let detail = parts.compactMap { $0 }.joined(separator: " · ")
            content.secondaryText = detail.isEmpty ? nil : detail
            timestamp.text = nil
            accessoryView = nil
        } else {
            timestamp.text = date
            timestamp.sizeToFit()
            accessoryView = date == nil ? nil : timestamp
        }
        if label.hasDraft || label.excerpt != nil || (label.machine != nil && separate == nil) {
            let detail = NSMutableAttributedString()
            if label.hasDraft {
                let pencil = NSTextAttachment()
                let symbol = UIImage.SymbolConfiguration(textStyle: .footnote)
                pencil.image = UIImage(systemName: "pencil", withConfiguration: symbol)?
                    .withTintColor(.secondaryLabel, renderingMode: .alwaysOriginal)
                detail.append(NSAttributedString(attachment: pencil))
                detail.append(NSAttributedString(string: " "))
            }
            let text = content.secondaryText ?? ""
            if let machine = label.machine, text.hasPrefix(machine) {
                detail.append(NSAttributedString(string: machine, attributes: [.foregroundColor: UIColor.label]))
                detail.append(NSAttributedString(string: String(text.dropFirst(machine.count))))
            } else {
                detail.append(NSAttributedString(string: text))
            }
            if let excerpt = label.excerpt {
                if detail.length > 0 { detail.append(NSAttributedString(string: "\n")) }
                let role = excerpt.byUser ? String(localized: "You") : String(localized: "Agent")
                detail.append(NSAttributedString(string: role + "  ", attributes: [
                    .foregroundColor: excerpt.byUser ? UIColor.secondaryLabel : UIColor.additionInk
                ]))
                let match = NSMutableAttributedString(string: excerpt.text)
                let bold = UIFont.boldSystemFont(ofSize: content.secondaryTextProperties.font.pointSize)
                for range in excerpt.highlights {
                    match.addAttributes([.font: bold, .foregroundColor: UIColor.label], range: range)
                }
                detail.append(match)
                content.secondaryTextProperties.numberOfLines = largeText ? 4 : 2
            }
            content.secondaryAttributedText = detail
        }
        var fields: String?
        if let lines = label.arranged {
            contentConfiguration = ThreadRowConfiguration(base: content, lines: lines, date: date,
                                                          machine: separate, keepSuffix: suffix != nil)
            fields = lines.joined().compactMap { part in
                if part.item == .projectIcon || part.text.isEmpty { return nil }
                if part.item == .machine && part.iconOnly,
                   label.detail == part.text || label.detail.hasPrefix(part.text + " · ") { return nil }
                return part.item == .agents ? part.item.name + " " + part.text : part.text
            }.joined(separator: ", ")
        } else if let separate {
            contentConfiguration = ThreadRowConfiguration(base: content, lines: [[.init(item: .title, text: label.title)]],
                                                          date: date, machine: separate, keepSuffix: suffix != nil)
        } else {
            contentConfiguration = content
        }
        accessibilityLabel = [label.title, appearance.label, fields, label.detail, label.excerpt?.text, date]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
        accessibilityHint = nil
        accessibilityTraits = .button
    }

    func clearWarning() {
        accessibilityValue = nil
        accessibilityCustomActions = nil
        accessoryView = timestamp.text == nil ? nil : timestamp
    }

    func warning(_ message: String, show: @escaping () -> Void) {
        accessibilityValue = message
        let action = String(localized: "Show machine warning")
        accessibilityCustomActions = [UIAccessibilityCustomAction(name: action) { _ in show(); return true }]
        var config = UIButton.Configuration.plain()
        config.contentInsets = .zero
        config.image = UIImage(systemName: "exclamationmark.triangle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 13))
        config.imagePlacement = .bottom
        config.imagePadding = 3
        config.baseForegroundColor = .warningInk
        if let date = timestamp.text {
            var title = AttributedString(date)
            title.font = timestamp.font
            title.foregroundColor = .secondaryLabel
            config.attributedTitle = title
        }
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in show() })
        button.frame.size = CGSize(width: max(44, button.intrinsicContentSize.width.rounded(.up)), height: 44)
        accessoryView = button
    }

    func heading(_ title: String, machine: String? = nil, suffix: String? = nil, count: Int, collapsed: Bool,
                 project: Bool, create: (() -> Void)?) {
        pressureID = nil
        var content = machine == nil ? UIListContentConfiguration.cell() : .subtitleCell()
        content.text = title
        content.textProperties.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(for: .systemFont(ofSize: 15, weight: .semibold))
        if let machine {
            content.secondaryText = machine
            content.secondaryTextProperties.font = .preferredFont(forTextStyle: .footnote, compatibleWith: traitCollection)
            content.secondaryTextProperties.color = .appText.withAlphaComponent(0.8)
            content.secondaryTextProperties.numberOfLines = 1
            content.secondaryTextProperties.lineBreakMode = suffix == nil ? .byTruncatingMiddle : .byTruncatingHead
        }
        content.textProperties.numberOfLines = 2
        content.image = project ? UIImage(named: collapsed ? "t3-folder" : "t3-folder-open")
            : UIImage(systemName: collapsed ? "chevron.forward" : "chevron.down")
        content.imageProperties.preferredSymbolConfiguration = .init(pointSize: 12, weight: .semibold)
        content.imageProperties.tintColor = .secondaryLabel
        content.imageProperties.reservedLayoutSize = CGSize(width: 20, height: 0)
        content.imageToTextPadding = 8
        content.directionalLayoutMargins = .init(top: 14, leading: 16, bottom: 12, trailing: 8)
        contentConfiguration = content
        let destination = [title, machine].compactMap { $0 }.joined(separator: ", ")
        accessibilityLabel = destination
        accessibilityValue = count.formatted()
        accessibilityHint = collapsed ? String(localized: "Expand") : String(localized: "Collapse")
        accessibilityTraits = [.button, .header]
        accessoryView = nil
        accessibilityCustomActions = nil
        guard let create else { return }
        let button = UIButton(type: .system)
        button.frame.size = CGSize(width: 44, height: 44)
        button.tintColor = .secondaryLabel
        button.setImage(UIImage(systemName: "plus"), for: .normal)
        let name = String(localized: "New thread in project") + ", " + destination
        button.accessibilityLabel = name
        button.addAction(UIAction { _ in create() }, for: .touchUpInside)
        accessoryView = button
        accessibilityCustomActions = [UIAccessibilityCustomAction(name: name) { _ in create(); return true }]
    }

    func action(_ title: String, symbol: String, color: UIColor) {
        pressureID = nil
        var content = UIListContentConfiguration.cell()
        content.text = title
        content.textProperties.color = color
        content.image = UIImage(systemName: symbol)
        content.imageProperties.tintColor = color
        contentConfiguration = content
        accessoryView = nil
        accessibilityCustomActions = nil
        accessibilityValue = nil
        accessibilityLabel = title
        accessibilityHint = nil
        accessibilityTraits = .button
    }
}
