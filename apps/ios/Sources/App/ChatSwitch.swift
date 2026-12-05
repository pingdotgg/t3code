import UIKit

struct ChatDestination: Equatable {
    let machine: String
    let title: String
    let name: String
    let status: String
    let color: UIColor
    let badge: String?

    var detail: String { [machine, title, status].joined(separator: ", ") }

    init(machine: String, sameMachine: Bool, thread fallback: ThreadSummary?, shell: ShellSnapshot,
         connected: Bool, needsAccount: Bool) {
        // A parked chat can stop its detail subscription. Its machine still receives the shell.
        let thread = fallback.flatMap { row in shell.threads.first { $0.id == row.id } } ?? fallback
        self.machine = machine
        title = thread?.title ?? String(localized: "New thread")
        name = sameMachine ? title : machine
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
    let item: UIBarButtonItem
    private let button = UIButton(type: .system)
    private let select: () -> Void
    private var destination: ChatDestination?

    init(select: @escaping () -> Void) {
        self.select = select
        item = UIBarButtonItem(customView: button)
        // Leave room for the active title beside the cover's clock. Both
        // directions keep the same target even when the status changes.
        button.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            button.widthAnchor.constraint(equalToConstant: 66),
            button.heightAnchor.constraint(equalToConstant: 44)
        ])
        button.accessibilityIdentifier = "chat.switch"
        button.addAction(UIAction { _ in select() }, for: .touchUpInside)
    }

    func show(_ next: ChatDestination) {
        guard destination != next else { return }
        destination = next
        let label = String(localized: "Switch to \(next.detail)")
        item.accessibilityLabel = label
        button.accessibilityLabel = label
        var config = UIButton.Configuration.plain()
        config.contentInsets = .init(top: 0, leading: 5, bottom: 0, trailing: 5)
        config.baseForegroundColor = .label
        config.titleAlignment = .center
        config.titleLineBreakMode = .byTruncatingTail
        config.subtitleLineBreakMode = .byTruncatingTail
        config.attributedTitle = AttributedString("⇄ " + next.name, attributes: AttributeContainer()
            .font(.systemFont(ofSize: 13, weight: .semibold)))
        config.attributedSubtitle = AttributedString(next.status, attributes: AttributeContainer()
            .font(.systemFont(ofSize: 11)).foregroundColor(next.color))
        button.configuration = config

        // Hold for the full destination when either line has to truncate.
        let action = UIAction(title: next.title) { [select] _ in select() }
        action.subtitle = next.machine + " · " + next.status
        button.menu = UIMenu(children: [action])
    }
}
