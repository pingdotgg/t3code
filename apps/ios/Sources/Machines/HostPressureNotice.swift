import UIKit

extension HostPressure.Kind {
    var title: String {
        switch self {
        case .memory: String(localized: "Low memory")
        case .disk: String(localized: "Low disk space")
        case .cpu: String(localized: "CPU overload")
        case .io: String(localized: "Slow disk")
        }
    }

    func explanation(freeBytes: Int?) -> String {
        switch self {
        case .memory: return String(localized: "Agents are waiting for memory. Stopping a large agent can help the others.")
        case .cpu: return String(localized: "Agents and builds are waiting for a free CPU.")
        case .io: return String(localized: "Agents are waiting for disk reads and writes.")
        case .disk:
            let help = String(localized: "Remove unused worktrees before the disk fills up and agents fail.")
            guard let freeBytes else { return help }
            let space = ByteCountFormatter.string(fromByteCount: Int64(freeBytes), countStyle: .file)
            return String(localized: "\(space) left for T3 Code data and worktrees.") + " " + help
        }
    }
}

extension HostPressure.Agent {
    var usage: String {
        guard let cores else { return ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .memory) }
        return cores == 1 ? String(localized: "1 core") : String(localized: "\(cores.formatted()) cores")
    }
}

@MainActor final class HostPressureNotice {
    struct Entry {
        let id: String
        let name: String
        let sample: HostPressure
        let warnings: [HostPressure.Warning]
    }

    private weak var presenter: UITableViewController?
    private let machines: () -> [WorkspaceController]
    private let changed: () -> Void
    private let open: (String, ThreadDestination) -> Void
    private weak var details: PressureDetails?
    private var detailMachine: String?
    private var wake: Task<Void, Never>?
    private var wakeDate: Date?
    private var entries: [Entry] = []
    private var marked: [MachineInbox.ID: HostPressure.Agent] = [:]
    private static let key = "hostPressureDismissals"
    var warning: HostPressure.Kind? { entries.first?.warnings.first?.kind }

    init(presenter: UITableViewController, machines: @escaping () -> [WorkspaceController],
         changed: @escaping () -> Void, open: @escaping (String, ThreadDestination) -> Void) {
        self.presenter = presenter
        self.machines = machines
        self.changed = changed
        self.open = open
    }

    deinit { wake?.cancel() }

    private lazy var button: UIBarButtonItem = {
        let item = UIBarButtonItem(image: UIImage(systemName: "exclamationmark.triangle.fill"),
            primaryAction: UIAction { [weak self] _ in self?.show() })
        item.accessibilityIdentifier = "machines.pressure"
        item.tintColor = .systemOrange
        return item
    }()

    func toolbar(_ shortcuts: [UIBarButtonItem]) -> [UIBarButtonItem] {
        guard !entries.isEmpty else { return shortcuts }
        return (shortcuts.isEmpty ? [.flexibleSpace()] : shortcuts) + [button]
    }

    private var hidden: [HostPressure.Dismissal] {
        guard let data = UserDefaults.standard.data(forKey: Self.key) else { return [] }
        return (try? JSONDecoder().decode([HostPressure.Dismissal].self, from: data)) ?? []
    }

    func mark(_ cell: SidebarCell) {
        guard let id = cell.pressureID, let agent = marked[id] else { return }
        let message = agent.rankedByCPU
            ? String(localized: "This agent is using \(agent.usage) while the CPU is overloaded.")
            : String(localized: "This agent is using \(agent.usage) while memory is low.")
        cell.warning(message) { [weak self] in
            guard let self, marked[id] != nil else { return }
            show(machine: id.machine)
        }
    }

    func update() {
        guard presenter != nil else { return }
        let hosts = machines()
        let now = Date()
        let old = warning
        let hides = hosts.contains { $0.hostPressure != nil } ? hidden : []
        let environments = hosts.map(\.environment)
        var next: [MachineInbox.ID: HostPressure.Agent] = [:]
        entries = hosts.compactMap { host in
            guard let pressure = host.hostPressure else { return nil }
            let id = host.environment.id
            if pressure.warnings.contains(where: { $0.kind == .memory || $0.kind == .cpu }) {
                for agent in pressure.agents {
                    if let thread = agent.threadID { next[.init(machine: id, thread: thread)] = agent }
                }
            }
            let visible = pressure.warnings.filter { warning in
                !hides.contains { $0.hides(warning, on: id, now: now) }
            }
            guard !visible.isEmpty else { return nil }
            return Entry(id: id, name: MachineInbox.name(host.environment, among: environments),
                         sample: pressure, warnings: visible)
        }
        // Samples can arrive during a fling. Leave the list snapshot and unrelated cells alone.
        if next != marked {
            let previous = marked
            marked = next
            let cells = presenter?.isViewLoaded == true ? presenter?.tableView.visibleCells : nil
            for case let cell as SidebarCell in cells ?? [] {
                guard let id = cell.pressureID, previous[id] != marked[id] else { continue }
                if marked[id] == nil { cell.clearWarning() } else { mark(cell) }
            }
        }
        let deadline = hides.compactMap(\.until).filter({ $0 > now }).min()
        if wakeDate != deadline {
            wakeDate = deadline
            wake?.cancel()
            if let deadline {
                wake = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(deadline.timeIntervalSince(now))) } catch { return }
                    self?.update()
                }
            }
        }
        if let first = entries.first, let warning = first.warnings.first {
            button.accessibilityLabel = entries.count > 1
                ? String(localized: "Warnings on \(entries.count) machines")
                : first.name + " · " + warning.kind.title
        }
        if warning != old { changed() }
        details?.display(detailEntries())
    }

    private func detailEntries() -> [Entry] {
        // The row still leads to the agent when the toolbar warning is hidden.
        guard let id = detailMachine else { return entries }
        guard let host = machines().first(where: { $0.environment.id == id }), let sample = host.hostPressure else { return [] }
        let name = MachineInbox.name(host.environment, among: host.sessions?.machines.map(\.environment) ?? [])
        return [Entry(id: id, name: name, sample: sample, warnings: sample.warnings)]
    }

    func show(machine: String? = nil, from pagePresenter: UIViewController? = nil) {
        guard let presenter = pagePresenter ?? presenter, presenter.presentedViewController == nil else { return }
        detailMachine = machine
        let entries = detailEntries()
        guard !entries.isEmpty else { return }
        let page = PressureDetails(style: .plain)
        page.machine = { [weak self] id in self?.machines().first { $0.environment.id == id } }
        page.open = open
        page.hide = { [weak self] entries, until in self?.hide(entries, until: until) }
        details = page
        page.display(entries)
        let navigation = UINavigationController(rootViewController: page)
        navigation.sheetPresentationController?.detents = [.medium(), .large()]
        if entries.count > 1 { navigation.sheetPresentationController?.selectedDetentIdentifier = .large }
        (presenter.splitViewController as? WorkspaceController)?.placeSheet(navigation)
        presenter.present(navigation, animated: true)
    }

    private func hide(_ displayed: [Entry], until: Date?) {
        let now = Date()
        var dismissals = hidden.filter { ($0.until ?? .distantFuture) > now }
        for entry in displayed {
            for warning in entry.warnings {
                dismissals.removeAll { $0.machine == entry.id && $0.kind == warning.kind }
                dismissals.append(.init(machine: entry.id, kind: warning.kind, since: warning.since, until: until))
            }
        }
        UserDefaults.standard.set(try? JSONEncoder().encode(dismissals), forKey: Self.key)
        let hosts = machines()
        for host in hosts { host.sidebar.updatePressure() }
        hosts.first?.sessions?.active?.inbox?.updatePressure()
    }
}
