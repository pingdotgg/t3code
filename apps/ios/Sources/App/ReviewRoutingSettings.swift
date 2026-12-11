import UIKit

private extension ReviewRoutingPermission {
    var title: String {
        switch self {
        case .off: String(localized: "Off")
        case .read: String(localized: "Read PRs")
        case .readWrite: String(localized: "Read and act")
        }
    }

    var detail: String {
        switch self {
        case .off: String(localized: "Keep source control requests on this environment.")
        case .read: String(localized: "Share PR data with other enabled environments.")
        case .readWrite: String(localized: "Actions may use broader source control permissions than the original environment.")
        }
    }
}

final class ReviewRoutingSettings: SettingsList {
    private var expanded: String?
    private var choices: [ReviewRoutingPermission] = []

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        title = String(localized: "Pull request routing")
        refresh()
    }

    private func refresh(saving: (String, ReviewGrant, ReviewRoutingPermission)? = nil) {
        guard tableView.allowsSelection else { return }
        tableView.allowsSelection = false
        performAction { [self] in
            defer { tableView.allowsSelection = true }
            let auth = EnvironmentAuth.shared
            var failure: Error?
            if let (id, expected, choice) = saving {
                do { try await auth.setReviewRoutingPermission(choice, for: id, replacing: expected) }
                catch { failure = error }
            }
            let saved = try await auth.saved()
            let grants = try await auth.reviewGrants()
            let machines = saved.filter { grants[$0.id]?.routes.contains($0) == true }
            choices = machines.map { grants[$0.id]?.access ?? .off }
            sections = machines.compactMap { machine -> Section? in
                guard let grant = grants[machine.id] else { return nil }
                let open = expanded == machine.id
                let addresses = grant.routes.compactMap { route in
                    route.settingsOrigin.map { route.isCloud ? "T3 Connect · " + $0 : $0 }
                }.sorted().joined(separator: "\n")
                let name = MachineInbox.name(machine, among: machines)
                var rows = [Row(name + " · " + grant.access.title, detail: addresses,
                                symbol: open ? "chevron.down" : "chevron.forward") { [weak self] in
                    self?.expanded = open ? nil : machine.id
                    self?.refresh()
                }]
                if open {
                    rows += ReviewRoutingPermission.allCases.map { choice in
                        Row(choice.title, detail: choice.detail) { [weak self] in
                            self?.refresh(saving: (machine.id, grant, choice))
                        }
                    }
                }
                let footer = machine.id == machines.last?.id
                    ? String(localized: "Choose environments you trust to share PR data and use each other's source control access. Enable both environments. This applies only to this client.") : nil
                return Section(nil, rows, footer: footer)
            }
            if let failure { throw failure }
        }
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = super.tableView(tableView, cellForRowAt: path)
        if path.row > 0, ReviewRoutingPermission.allCases[path.row - 1] == choices[path.section] {
            cell.accessoryType = .checkmark
            cell.accessibilityTraits.insert(.selected)
        }
        return cell
    }
}
