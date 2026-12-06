import UIKit

extension UINavigationItem {
    func setTitle(_ name: String, machine: String, count: String? = nil) {
        let owner = count.map { machine + " · " + $0 } ?? machine
        if #available(iOS 26, *) {
            title = name
            setMachineSubtitle(machine, in: owner)
        } else {
            title = owner + " · " + name
        }
    }

    @available(iOS 26, *)
    func setMachineSubtitle(_ machine: String?, in text: String) {
        guard let machine else {
            attributedSubtitle = nil
            subtitle = text
            return
        }
        var value = AttributedString(text)
        if let range = value.range(of: machine) {
            value[range].foregroundColor = UIColor.label
            let font = UIFont.preferredFont(forTextStyle: .footnote)
            value[range].font = UIFont.boldSystemFont(ofSize: font.pointSize)
        }
        attributedSubtitle = value
    }
}

struct ChatDestination: Equatable {
    let machine: String
    var title: String
    let status: String
    let color: UIColor
    let badge: String?

    var detail: String { [machine, title, status].joined(separator: ", ") }

    init(machine: String, thread fallback: ThreadSummary?, shell: ShellSnapshot,
         connected: Bool, needsAccount: Bool) {
        // A parked chat can stop its detail subscription. Its machine still receives the shell.
        let thread = fallback.flatMap { row in shell.threads.first { $0.id == row.id } } ?? fallback
        self.machine = machine
        title = thread?.title ?? String(localized: "New thread")
        if needsAccount {
            (status, color, badge) = (String(localized: "Sign in"), .systemOrange, "!")
        } else if !connected || shell.isCached {
            (status, color, badge) = (String(localized: "Offline"), .systemOrange, "×")
        } else if thread?.needsAttention == true {
            (status, color, badge) = (String(localized: "Needs attention"), .systemOrange, "!")
        } else if thread?.isRunning == true {
            (status, color, badge) = (String(localized: "Working"), .systemCyan, "…")
        } else if thread?.status == "failed" {
            (status, color, badge) = (String(localized: "Failed"), .systemRed, "!")
        } else if thread?.isUnread == true {
            (status, color, badge) = (String(localized: "Unread"), .systemCyan, "•")
        } else if thread?.status == "completed" {
            (status, color, badge) = (String(localized: "Done"), .systemGreen, nil)
        } else {
            (status, color, badge) = (String(localized: "Idle"), .secondaryLabel, nil)
        }
    }
}

@MainActor
final class ChatSwitch {
    let button = UIButton(type: .system)
    let barItem = UIBarButtonItem()
    private let name = UILabel()
    private let status = UILabel()
    private let select: () -> Void
    private var destination: ChatDestination?

    init(select: @escaping () -> Void) {
        self.select = select
        button.translatesAutoresizingMaskIntoConstraints = false
        button.isAccessibilityElement = true
        button.accessibilityTraits.insert(.button)
        button.accessibilityIdentifier = "chat.switch"
        button.addAction(UIAction { _ in select() }, for: .touchUpInside)
        let arrows = UIImageView(image: UIImage(systemName: "arrow.left.arrow.right"))
        arrows.setContentHuggingPriority(.required, for: .horizontal)
        name.setContentHuggingPriority(.defaultLow - 1, for: .horizontal)
        name.font = .preferredFont(forTextStyle: .subheadline)
        name.adjustsFontForContentSizeCategory = true
        name.lineBreakMode = .byTruncatingMiddle
        status.font = .preferredFont(forTextStyle: .footnote)
        status.adjustsFontForContentSizeCategory = true
        status.setContentCompressionResistancePriority(.defaultHigh + 1, for: .horizontal)
        let row = UIStackView(arrangedSubviews: [arrows, name, status])
        row.axis = .horizontal
        row.alignment = .center
        row.spacing = 10
        row.isUserInteractionEnabled = false
        row.translatesAutoresizingMaskIntoConstraints = false
        button.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: button.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: button.trailingAnchor, constant: -16),
            row.topAnchor.constraint(equalTo: button.topAnchor, constant: 6),
            row.bottomAnchor.constraint(equalTo: button.bottomAnchor, constant: -6),
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            button.heightAnchor.constraint(greaterThanOrEqualTo: name.heightAnchor, constant: 12)
        ])
    }

    // A pushed result and the chat below it cannot share one navigation item.
    func makeBarItem() -> UIBarButtonItem {
        let item = UIBarButtonItem(primaryAction: barItem.primaryAction, menu: barItem.menu)
        item.accessibilityLabel = barItem.accessibilityLabel
        item.accessibilityIdentifier = barItem.accessibilityIdentifier
        if #available(iOS 26, *) { item.badge = barItem.badge }
        return item
    }

    func show(_ next: ChatDestination) {
        guard destination != next else { return }
        destination = next
        button.accessibilityLabel = String(localized: "Switch to \(next.detail)")
        name.text = next.machine + " · " + next.title
        status.text = next.status
        status.textColor = next.color
        let action = UIAction(title: next.title) { [select] _ in select() }
        action.subtitle = next.machine + " · " + next.status
        button.menu = UIMenu(children: [action])
        barItem.primaryAction = UIAction(title: "⇄ " + next.machine) { [select] _ in select() }
        barItem.accessibilityLabel = button.accessibilityLabel
        barItem.accessibilityIdentifier = "chat.switch"
        barItem.menu = button.menu
        if #available(iOS 26, *) {
            barItem.badge = next.badge.map {
                var badge = UIBarButtonItem.Badge.string($0)
                badge.backgroundColor = next.color
                badge.foregroundColor = .black
                return badge
            }
        }
    }
}
