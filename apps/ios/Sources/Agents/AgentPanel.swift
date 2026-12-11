import UIKit

final class AgentPanel: UITableViewController {
    private enum Action: Equatable {
        case agent(AgentRecord), thread(AgentThread), log, text(String), stop(AgentStop)
    }

    private struct Row: Equatable {
        var title: String
        var subtitle: String?
        var icon: String?
        var active = false
        var failed = false
        var start: Date?
        var end: Date?
        var stop: AgentStop?
        var action: Action?
    }

    private struct Section: Equatable {
        let title: String?
        let rows: [Row]
    }

    private let bar: AgentBar
    private let selected: AgentRecord?
    private var sections: [Section] = []
    private var clock: Timer?

    init(bar: AgentBar, selected: AgentRecord? = nil) {
        self.bar = bar
        self.selected = selected
        super.init(style: .plain)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "work")
        refresh()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        refresh()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        updateClock()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        clock?.invalidate()
        clock = nil
    }

    private func updateClock() {
        let ticking = view.window != nil && navigationController?.topViewController === self &&
            sections.contains { $0.rows.contains { $0.active && $0.start != nil } }
        guard ticking != (clock != nil) else { return }
        clock?.invalidate()
        clock = nil
        guard ticking else { return }
        clock = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        clock?.tolerance = 0.15
    }

    private func tick() {
        for path in tableView.indexPathsForVisibleRows ?? [] {
            let row = sections[path.section].rows[path.row]
            guard row.active, let stack = tableView.cellForRow(at: path)?.accessoryView as? UIStackView else { continue }
            (stack.arrangedSubviews.first as? UILabel)?.text = elapsed(row)
        }
    }

    private func agentRow(_ agent: AgentRecord, canOperate: Bool) -> Row {
        let raw = agent.raw
        let model = raw["executedModel"].string ?? raw["modelSelection"]["model"].string ?? raw["model"].string
        let memberCount = raw["workflow"]["agents"].array.map { members in
            let finished = members.filter { $0["state"] == "completed" }.count
            return String(localized: "\(finished)/\(members.count) completed")
        }
        let metadata = [AgentRecord.status(raw["status"]), model, memberCount, raw["remoteChild"]["label"].string]
            .compactMap { $0 }.joined(separator: " · ")
        let preview = agent.preview.map { String($0.prefix(260)).trimmingCharacters(in: .whitespacesAndNewlines) }
        let subtitle = [metadata, preview == agent.name ? nil : preview].compactMap { $0 }.joined(separator: "\n")
        return Row(title: agent.name, subtitle: subtitle, icon: agent.workflow ? "point.3.connected.trianglepath.dotted" : "person",
                   active: agent.active, failed: raw["status"] == "failed", start: agent.started,
                   end: raw["completedAt"].workspaceDate, stop: canOperate ? agent.stop : nil, action: .agent(agent))
    }

    func refresh() {
        var next: [Section] = []
        var stop: AgentStop?
        title = String(localized: "Agents")
        if let roster = bar.roster {
            if let selected {
                let agent = roster.all.first { $0.id == selected.id && $0.raw["threadId"] == selected.raw["threadId"] } ?? selected
                title = agent.name
                stop = agent.stop.flatMap { roster.permits($0) ? $0 : nil }
                next = details(agent)
            } else {
                if roster.source.inspect {
                    next.append(Section(title: nil, rows: [Row(title: String(localized: "Work log"), icon: "text.alignleft", action: .log)]))
                }
                let ids = Set(roster.current.map(\.id))
                let others = roster.all.filter { !ids.contains($0.id) }
                let canOperate = roster.source.canOperate
                if !roster.current.isEmpty {
                    next.append(Section(title: nil, rows: roster.current.map { agentRow($0, canOperate: canOperate) }))
                }
                if !roster.background.isEmpty {
                    var rows = roster.background.map { task, destination -> Row in
                        let kind: String
                        let icon: String
                        switch task["kind"] {
                        case "monitor": kind = String(localized: "Monitor"); icon = "clock"
                        case "command": kind = String(localized: "Command"); icon = "terminal"
                        case "subagent": kind = String(localized: "Agent"); icon = "person"
                        default: kind = String(localized: "Background task"); icon = "gearshape"
                        }
                        let text = task["description"].string ?? task["command"].string ?? kind
                        return Row(title: text, subtitle: text == kind ? nil : kind, icon: icon, active: true,
                                   action: destination.map(Action.thread) ?? .text(task["command"].string ?? text))
                    }
                    if let target = roster.backgroundStop {
                        let stopping = bar.stopping.contains(target)
                        let title = stopping ? String(localized: "Stopping…") : String(localized: "Stop all work")
                        rows.append(Row(title: title, icon: "stop.fill", failed: true, action: stopping ? nil : .stop(target)))
                    }
                    next.append(Section(title: String(localized: "Background work"), rows: rows))
                }
                if !others.isEmpty {
                    next.append(Section(title: String(localized: "Earlier agents"), rows: others.map { agentRow($0, canOperate: canOperate) }))
                }
            }
        }
        navigationItem.rightBarButtonItem = stop.map { target in
            let button = UIBarButtonItem(image: UIImage(systemName: "stop.fill"), primaryAction: UIAction { [weak self] _ in
                guard let self else { return }
                bar.confirm(target, name: title ?? "", from: self)
            })
            button.accessibilityLabel = String(localized: "Stop")
            button.tintColor = .deletionInk
            button.isEnabled = !bar.stopping.contains(target)
            return button
        }
        if next.isEmpty {
            var state = UIContentUnavailableConfiguration.empty()
            state.text = String(localized: "No agents or background work")
            contentUnavailableConfiguration = state
        } else { contentUnavailableConfiguration = nil }
        let sameShape = sections.map(\.title) == next.map(\.title) && sections.map(\.rows.count) == next.map(\.rows.count)
        sections = next
        if sameShape {
            tableView.reconfigureRows(at: tableView.indexPathsForVisibleRows ?? [])
        } else {
            tableView.reloadData()
        }
        updateClock()
    }

    private func details(_ agent: AgentRecord) -> [Section] {
        var summary = agentRow(agent, canOperate: false)
        summary.action = agent.destination.map(Action.thread)
        if summary.action != nil { summary.title = String(localized: "Open thread") }
        var rows = [summary]
        for (key, title) in [("prompt", String(localized: "Prompt")), ("progress", String(localized: "Progress")), ("result", String(localized: "Result"))] {
            if let text = agent.raw[key].string, !text.isEmpty {
                rows.append(Row(title: title, subtitle: String(text.prefix(480)), action: .text(text)))
            }
        }
        var sections = [Section(title: nil, rows: rows)]
        let workflow = agent.raw["workflow"]
        let phases = workflow["phases"].array ?? []
        let members = Dictionary(grouping: workflow["agents"].array ?? []) { $0["phaseIndex"].int ?? .max }
        for index in members.keys.sorted() {
            let phase = phases.first { $0["index"].int == index }?["title"].string
            let entries = (members[index] ?? []).map { member -> Row in
                let text = [member["prompt"].string, member["result"].string].compactMap { $0 }.joined(separator: "\n\n")
                let info = [AgentRecord.status(member["state"]), member["model"].string, member["effort"].string]
                    .compactMap { $0 }.joined(separator: " · ")
                let subtitle = text.isEmpty ? info : info + "\n" + text.prefix(260)
                return Row(title: member["label"].string ?? String(localized: "Agent"), subtitle: subtitle, icon: "person",
                           active: member["state"] == "running", failed: member["state"] == "failed",
                           start: member["startedAt"].workspaceDate, end: member["completedAt"].workspaceDate,
                           action: AgentThread(member).map(Action.thread) ?? (text.isEmpty ? nil : .text(text)))
            }
            sections.append(Section(title: phase ?? String(localized: "Agents"), rows: entries))
        }
        return sections
    }

    private func elapsed(_ row: Row) -> String? {
        guard let start = row.start, let end = row.end ?? (row.active ? Date() : nil) else { return nil }
        let seconds = max(0, Int(end.timeIntervalSince(start)))
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { sections[section].rows.count }
    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { sections[section].title }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let row = sections[path.section].rows[path.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "work", for: path)
        var content = UIListContentConfiguration.subtitleCell()
        content.text = row.title
        content.textProperties.numberOfLines = 2
        content.secondaryText = row.subtitle
        content.secondaryTextProperties.numberOfLines = 3
        content.secondaryTextProperties.color = row.failed ? .deletionInk : .secondaryLabel
        if let icon = row.icon { content.image = UIImage(systemName: icon) }
        content.imageProperties.tintColor = row.failed ? .deletionInk : row.active ? .systemBlue : .secondaryLabel
        if case .stop = row.action { content.textProperties.color = .deletionInk }
        cell.contentConfiguration = content
        cell.selectionStyle = row.action == nil ? .none : .default
        cell.accessibilityTraits = row.action == nil ? .staticText : .button
        cell.accessibilityCustomActions = nil
        let trailing = UIStackView()
        trailing.alignment = .center
        trailing.spacing = 6
        if let time = elapsed(row) {
            let label = UILabel()
            label.font = .monospacedDigitSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .caption1).pointSize, weight: .regular)
            label.textColor = .secondaryLabel
            label.text = time
            label.textAlignment = .right
            label.adjustsFontSizeToFitWidth = true
            label.widthAnchor.constraint(greaterThanOrEqualToConstant: 40).isActive = true
            trailing.addArrangedSubview(label)
        }
        if let target = row.stop {
            let stop = UIButton(type: .system, primaryAction: UIAction(image: UIImage(systemName: "stop.fill")) { [weak self] _ in
                guard let self else { return }
                bar.confirm(target, name: row.title, from: self)
            })
            stop.accessibilityLabel = String(localized: "Stop \(row.title)")
            stop.tintColor = .deletionInk
            stop.isEnabled = !bar.stopping.contains(target)
            stop.widthAnchor.constraint(equalToConstant: 44).isActive = true
            stop.heightAnchor.constraint(equalToConstant: 44).isActive = true
            trailing.addArrangedSubview(stop)
            cell.accessibilityCustomActions = [UIAccessibilityCustomAction(name: String(localized: "Stop")) { [weak self] _ in
                guard let self else { return false }
                bar.confirm(target, name: row.title, from: self)
                return true
            }]
        }
        switch row.action {
        case .stop, nil: break
        default:
            let arrow = UIImageView(image: UIImage(systemName: "chevron.forward", withConfiguration: UIImage.SymbolConfiguration(textStyle: .caption1)))
            arrow.tintColor = .tertiaryLabel
            trailing.addArrangedSubview(arrow)
        }
        trailing.frame.size = trailing.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        cell.accessoryView = trailing.arrangedSubviews.isEmpty ? nil : trailing
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        tableView.deselectRow(at: path, animated: true)
        let row = sections[path.section].rows[path.row]
        switch row.action {
        case .agent(let agent): bar.open(agent)
        case .thread(let thread): bar.open(thread)
        case .log: bar.openLog()
        case .text(let text): bar.show(AgentTextController(title: row.title, text: text))
        case .stop(let target): bar.confirm(target, name: row.title, from: self)
        case nil: break
        }
    }
}
