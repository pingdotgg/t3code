import UIKit

final class MessageIndexController: UITableViewController {
    var select: ((String?) -> Void)?
    var loadEarlier: ((TimelineRequest) -> Void)?
    private enum Row: Equatable {
        case message(TimelineItem)
        case page(TimelineRequest)
    }
    private var rows: [Row] = []
    private var loading: TimelineRequest?
    private var current: String?

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Your messages")
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "message")
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        let latest = UIBarButtonItem(image: UIImage(systemName: "arrow.down.to.line"), primaryAction: UIAction { [weak self] _ in
            self?.finish(nil)
        })
        latest.accessibilityLabel = String(localized: "Jump to latest message")
        navigationItem.rightBarButtonItem = latest
    }

    func update(_ items: [TimelineItem], current: String?, pages: TimelinePages, loading: TimelineRequest?) {
        var next: [Row] = []
        for index in 0...items.count {
            for control in pages.controls[index] ?? [] {
                if case .gap(let id) = control { next.append(.page(.gap(id))) }
            }
            if index < items.count, items[index].kind == .user { next.append(.message(items[index])) }
        }
        next.reverse()
        if pages.top != nil { next.append(.page(.earlier)) }
        guard !isViewLoaded || next != rows || self.current != current || self.loading != loading else { return }
        rows = next
        self.current = current
        self.loading = loading
        tableView.reloadData()
        var empty = UIContentUnavailableConfiguration.empty()
        empty.text = String(localized: "No messages yet")
        contentUnavailableConfiguration = rows.isEmpty ? empty : nil
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        rows.count
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "message", for: path)
        cell.backgroundColor = .appBackground
        var content = UIListContentConfiguration.subtitleCell()
        content.directionalLayoutMargins.top = 12
        content.directionalLayoutMargins.bottom = 12
        cell.accessoryType = .none
        cell.accessibilityTraits = .button
        switch rows[path.row] {
        case .message(let message):
            let excerpt = message.text.prefix(240).trimmingCharacters(in: .whitespacesAndNewlines)
            content.text = excerpt.isEmpty ? String(localized: "Attachment") : excerpt
            content.textProperties.numberOfLines = 3
            content.secondaryText = message.createdAt?.formatted(date: .abbreviated, time: .shortened)
            content.secondaryTextProperties.color = .secondaryLabel
            if current == message.id {
                cell.accessoryType = .checkmark
                cell.accessibilityTraits.insert(.selected)
            }
        case .page(let request):
            if loading == request { content.text = String(localized: "Loading…") }
            else if request == .earlier { content.text = String(localized: "Load earlier messages") }
            else { content.text = String(localized: "Load missing messages") }
            content.textProperties.color = loading != nil ? .secondaryLabel : .systemBlue
            if loading != nil { cell.accessibilityTraits.insert(.notEnabled) }
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        tableView.deselectRow(at: path, animated: true)
        switch rows[path.row] {
        case .message(let message): finish(message.id)
        case .page(let request): if loading == nil { loadEarlier?(request) }
        }
    }

    private func finish(_ id: String?) {
        dismiss(animated: true) { [select] in select?(id) }
    }
}
