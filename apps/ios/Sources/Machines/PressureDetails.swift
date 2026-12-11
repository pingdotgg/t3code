import UIKit

final class PressureDetails: UITableViewController {
    typealias Entry = HostPressureNotice.Entry
    var machine: ((String) -> WorkspaceController?)?
    var open: ((String, ThreadDestination) -> Void)?
    var hide: (([Entry], Date?) -> Void)?
    private var entries: [Entry] = []
    private var stopped: [ForceStop] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Machine warnings")
        tableView.backgroundColor = .appBackground
        tableView.separatorStyle = .none
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Hide"), menu: UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] done in done(self?.options() ?? []) }
        ]))
    }

    func display(_ entries: [Entry]) {
        self.entries = entries
        guard isViewLoaded else { return }
        navigationItem.rightBarButtonItem?.isEnabled = !entries.isEmpty
        tableView.reloadData()
    }

    private func options() -> [UIMenuElement] {
        let displayed = entries
        func action(_ title: String, until: @escaping () -> Date?) -> UIAction {
            UIAction(title: title) { [weak self] _ in
                self?.hide?(displayed, until())
                self?.dismiss(animated: true)
            }
        }
        var items: [UIAction] = []
        if displayed.allSatisfy({ $0.warnings.allSatisfy { $0.since != nil } }) {
            items.append(action(String(localized: "Until it clears")) { nil })
        }
        items.append(action(String(localized: "1 hour")) { Date().addingTimeInterval(3600) })
        items.append(action(String(localized: "Tomorrow at 9 AM")) {
            let calendar = Calendar.current
            let tomorrow = calendar.date(byAdding: .day, value: 1, to: Date()) ?? Date().addingTimeInterval(86400)
            return calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        })
        return items
    }

    override func numberOfSections(in tableView: UITableView) -> Int { max(1, entries.count) }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        entries.isEmpty ? String(localized: "No active warnings") : entries[section].name
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        guard !entries.isEmpty else { return 0 }
        let entry = entries[section]
        return entry.warnings.count + entry.sample.agents.count
    }

    private func thread(_ id: String, on host: WorkspaceController) -> ThreadSummary? {
        guard host.shellReady, host.environment.permissions.contains("orchestration:read"),
              let thread = host.snapshot.threads.first(where: { $0.id == id }) else { return nil }
        return host.sidebar.visibleThreads([thread]).first
    }

    private func target(_ id: String, on host: WorkspaceController) -> ForceStop? {
        guard machine?(host.environment.id) === host, host.hostPressure?.agents.contains(where: { $0.threadID == id }) == true,
              let thread = thread(id, on: host) else { return nil }
        let run = thread.activeRunId ?? (thread.status == "queued" ? nil : thread.raw["latestRunId"].string)
        return ForceStop(on: host, thread: id, run: run, subscription: host.configuration?.subscription)
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let entry = entries[path.section]
        let cell = UITableViewCell()
        cell.backgroundColor = .appBackground
        cell.selectionStyle = .none
        var config = UIListContentConfiguration.subtitleCell()
        config.textProperties.numberOfLines = 0
        config.secondaryTextProperties.numberOfLines = 0
        if path.row < entry.warnings.count {
            let kind = entry.warnings[path.row].kind
            config.text = kind.title
            config.textProperties.color = .warningInk
            config.secondaryText = kind.explanation(freeBytes: entry.sample.freeBytes)
        } else {
            let agent = entry.sample.agents[path.row - entry.warnings.count]
            config.secondaryText = agent.usage
            config.text = agent.threadID == nil ? String(localized: "\(agent.name) (shared)") : agent.name
            if let id = agent.threadID, let host = machine?(entry.id), let thread = thread(id, on: host) {
                let name = thread.title.isEmpty ? agent.name : thread.title
                config.text = name
                config.textProperties.color = .systemBlue
                cell.accessibilityTraits = .link
                cell.selectionStyle = .default
                let target = target(id, on: host)
                if let target, stopped.contains(target) {
                    // The resource sample can lag behind the stop reply.
                    config.secondaryText = String(localized: "Stopped")
                } else if let target {
                    let button = UIButton(type: .system)
                    let busy = host.forceStopping.contains(id)
                    button.isEnabled = !busy
                    button.setTitle(busy ? String(localized: "Stopping…") : String(localized: "Force stop"), for: .normal)
                    button.accessibilityLabel = busy ? String(localized: "Stopping…") : String(localized: "Force stop \(name)")
                    button.tintColor = .deletionInk
                    button.sizeToFit()
                    if !busy && button.bounds.width > tableView.bounds.width * 0.36 {
                        button.setTitle(nil, for: .normal)
                        button.setImage(UIImage(systemName: "stop.circle"), for: .normal)
                        button.frame.size.width = 44
                    }
                    button.frame.size.height = max(44, button.bounds.height)
                    button.addAction(UIAction { [weak self, weak host] _ in
                        guard let self, let host else { return }
                        target.confirm(on: host, from: self, name: name, stopped: { [weak self] in
                            self?.stopped.append(target)
                        }) { [weak self, weak host] in
                            guard let host else { return nil }
                            return self?.target(id, on: host)
                        }
                    }, for: .touchUpInside)
                    cell.accessoryView = button
                }
            }
        }
        cell.contentConfiguration = config
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        tableView.deselectRow(at: path, animated: true)
        let entry = entries[path.section]
        guard path.row >= entry.warnings.count, let id = entry.sample.agents[path.row - entry.warnings.count].threadID,
              let host = machine?(entry.id), thread(id, on: host) != nil else { return }
        dismiss(animated: true) { [weak host, machine, open] in
            guard let host, machine?(entry.id) === host else { return }
            open?(entry.id, ThreadDestination(id: id))
        }
    }
}
