import UIKit

extension SidebarList {
    func name(for group: Group) -> String {
        switch group {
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

private extension SidebarList.State {
    var appearance: (symbol: String, color: UIColor, label: String?) {
        switch self {
        case .attention: ("exclamationmark.bubble.fill", .systemOrange, String(localized: "Needs attention"))
        case .working: ("waveform", .systemGreen, String(localized: "Working"))
        case .failed: ("exclamationmark.triangle", .systemRed, String(localized: "Failed"))
        case .snoozed: ("moon.zzz", .systemIndigo, String(localized: "Snoozed"))
        case .unread: ("circle.fill", .systemBlue, String(localized: "Unread"))
        case .pinned: ("pin.fill", .secondaryLabel, String(localized: "Pinned"))
        case .settled: ("checkmark", .secondaryLabel, String(localized: "Settled"))
        case .archived: ("archivebox", .secondaryLabel, String(localized: "Archived"))
        case .idle: ("bubble.left", .secondaryLabel, nil)
        }
    }
}

final class SidebarCell: UITableViewCell {
    private let timestamp = UILabel()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .black
        timestamp.textColor = .secondaryLabel
        timestamp.font = .preferredFont(forTextStyle: .caption1)
        timestamp.adjustsFontForContentSizeCategory = true
        let selected = UIView()
        selected.backgroundColor = .secondarySystemFill
        selectedBackgroundView = selected
        isAccessibilityElement = true
    }

    required init?(coder: NSCoder) { fatalError() }

    func show(_ label: SidebarList.Label) {
        let appearance = label.state.appearance
        var content = UIListContentConfiguration.subtitleCell()
        content.text = label.title
        content.textProperties.font = .preferredFont(forTextStyle: label.unread ? .headline : .body)
        content.textProperties.numberOfLines = traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? 0 : (label.wrapTitle ? 2 : 1)
        content.secondaryText = label.detail.isEmpty ? nil : label.detail
        content.secondaryTextProperties.font = .preferredFont(forTextStyle: .footnote)
        content.secondaryTextProperties.color = .secondaryLabel
        content.secondaryTextProperties.numberOfLines = 1
        content.image = UIImage(systemName: appearance.symbol)
        content.imageProperties.tintColor = appearance.color
        content.imageProperties.preferredSymbolConfiguration = .init(textStyle: label.state == .unread ? .caption2 : .subheadline)
        content.imageProperties.reservedLayoutSize = CGSize(width: 20, height: 0)
        content.imageToTextPadding = 10
        content.textToSecondaryTextVerticalPadding = 3
        let vertical: CGFloat = label.detail.isEmpty ? 13 : 10
        content.directionalLayoutMargins = .init(top: vertical, leading: 16, bottom: vertical, trailing: 12)
        let date = label.date.map { date in
            if Calendar.current.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
            return date.formatted(.dateTime.month(.abbreviated).day())
        }
        if traitCollection.preferredContentSizeCategory.isAccessibilityCategory {
            let detail = [date, content.secondaryText].compactMap { $0 }.joined(separator: " · ")
            content.secondaryText = detail.isEmpty ? nil : detail
            content.secondaryTextProperties.numberOfLines = 2
            accessoryView = nil
        } else {
            timestamp.text = date
            timestamp.sizeToFit()
            accessoryView = date == nil ? nil : timestamp
        }
        contentConfiguration = content
        accessibilityLabel = [label.title, appearance.label, label.detail, date].compactMap { $0 }.joined(separator: ", ")
        accessibilityHint = nil
        accessibilityTraits = .button
    }

    func heading(_ title: String, count: Int, collapsed: Bool) {
        var content = UIListContentConfiguration.cell()
        content.text = count > 0 ? "\(title)  \(count.formatted())" : title
        content.textProperties.font = .preferredFont(forTextStyle: .headline)
        content.image = UIImage(systemName: collapsed ? "chevron.forward" : "chevron.down")
        content.imageProperties.preferredSymbolConfiguration = .init(textStyle: .caption1)
        content.imageProperties.tintColor = .secondaryLabel
        content.imageProperties.reservedLayoutSize = CGSize(width: 20, height: 0)
        content.imageToTextPadding = 10
        contentConfiguration = content
        accessoryView = nil
        accessibilityLabel = content.text
        accessibilityHint = collapsed ? String(localized: "Expand") : String(localized: "Collapse")
        accessibilityTraits = [.button, .header]
    }

    func action(_ title: String, symbol: String, color: UIColor) {
        var content = UIListContentConfiguration.cell()
        content.text = title
        content.textProperties.color = color
        content.image = UIImage(systemName: symbol)
        content.imageProperties.tintColor = color
        contentConfiguration = content
        accessoryView = nil
        accessibilityLabel = title
        accessibilityHint = nil
        accessibilityTraits = .button
    }
}
