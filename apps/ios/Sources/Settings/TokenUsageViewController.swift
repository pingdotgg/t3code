import UIKit

private struct UsageReport: Sendable {
    let window: UsageWindow
    let records: UsageRecords
    let all: TokenUsage

    @concurrent static func merge(_ summaries: [String: JSON], window: UsageWindow) async -> Self {
        let records = UsageRecords(summaries)
        return Self(window: window, records: records, all: TokenUsage(records))
    }
}

final class TokenUsageViewController: SettingsList {
    struct Machine: Sendable {
        let environment: SavedEnvironment
        let name: String
        let rpc: RPCClient
        var labels: [String: String] = [:]
        var currentLimits: @MainActor @Sendable () -> [SubscriptionStatus.Window] = { [] }
        var id: String { environment.id }
        var canReadProviders: Bool { environment.permissions.contains("orchestration:read") }
    }

    private let machines: [Machine]
    private var selected: Set<String> = []
    private var included: [Machine] { machines.filter { selected.isEmpty || selected.contains($0.id) } }
    private let overview = UsageOverview()
    private var measuredWidth: CGFloat?
    private var metric: TokenUsage.Metric { overview.metric.selectedSegmentIndex == 0 ? .cost : .tokens }
    private var showingLimits: Bool { overview.metric.selectedSegmentIndex == 2 }
    private var provider: String?
    private var report: UsageReport?
    private var usage = TokenUsage(.null)
    private var loads: [String: Task<Void, Never>] = [:]
    private var merge: Task<Void, Never>?
    private var summaries: [String: JSON] = [:]
    private var limits: [String: JSON] = [:]
    private var failures: [String: String] = [:]
    private var pending = Set<String>()
    private var reviewedAccess = false

    init(machines: [Machine]) {
        self.machines = machines
        super.init(style: .insetGrouped)
        title = String(localized: "Usage")
    }

    func showAllLimits() {
        if isViewLoaded {
            tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        }
        guard !showingLimits || !selected.isEmpty else { return }
        selected.removeAll()
        overview.metric.selectedSegmentIndex = 2
        if isViewLoaded {
            configureMachines()
            fetch()
        }
    }

    func matches(_ hosts: [Machine]) -> Bool {
        machines.count == hosts.count && zip(machines, hosts).allSatisfy {
            $0.rpc === $1.rpc && $0.environment == $1.environment && $0.name == $1.name
        }
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit {
        for task in loads.values { task.cancel() }
        merge?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.resizeOverview()
            self.tableView.reloadData()
        }
        configureMachines()
        overview.range.addAction(UIAction { [weak self] _ in self?.fetch() }, for: .valueChanged)
        overview.metric.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            if overview.range.isHidden != showingLimits { fetch() }
            else { render(selected: overview.chart.selected) }
        }, for: .valueChanged)
        overview.onSelection = { [weak self] index in self?.renderSections(selected: index) }
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.fetch(refresh: true) }, for: .valueChanged)
        fetch()
    }

    private func configureMachines() {
        guard machines.count > 1 else { return }
        let all = String(localized: "All machines")
        var actions = [UIAction(title: all, state: selected.isEmpty ? .on : .off) { [weak self] _ in
            self?.selected.removeAll()
            self?.configureMachines()
            self?.fetch()
        }]
        for machine in machines {
            actions.append(UIAction(title: machine.name, subtitle: failures[machine.id],
                                    state: selected.contains(machine.id) ? .on : .off) { [weak self] _ in
                guard let self else { return }
                if !selected.insert(machine.id).inserted { selected.remove(machine.id) }
                if selected.count == machines.count { selected.removeAll() }
                configureMachines()
                fetch()
            })
        }
        var config = UIButton.Configuration.plain()
        config.title = title
        config.subtitle = selected.isEmpty ? all : included.map(\.name).joined(separator: ", ")
        config.titleAlignment = .center
        config.subtitleLineBreakMode = .byTruncatingTail
        config.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(scale: .small))
        config.imagePlacement = .trailing
        config.imagePadding = 4
        config.baseForegroundColor = .label
        let button = UIButton(configuration: config)
        button.menu = UIMenu(title: String(localized: "Filter by machine"), children: actions)
        button.showsMenuAsPrimaryAction = true
        navigationItem.titleView = button
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if measuredWidth != tableView.bounds.width { resizeOverview() }
    }

    private func resizeOverview() {
        let width = tableView.bounds.width
        guard width > 0 else { return }
        measuredWidth = width
        let size = overview.systemLayoutSizeFitting(CGSize(width: width, height: 0),
                                                   withHorizontalFittingPriority: .required,
                                                   verticalFittingPriority: .fittingSizeLevel)
        let fitted = CGSize(width: width, height: ceil(size.height))
        guard overview.frame.size != fitted else { return }
        overview.frame.size = fitted
        tableView.tableHeaderView = overview
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if reviewedAccess || loads.isEmpty {
            let refresh = reviewedAccess
            reviewedAccess = false
            fetch(refresh: refresh)
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if showingLimits || !failures.isEmpty {
            for task in loads.values { task.cancel() }
            loads.removeAll()
        }
    }

    private func fetch(refresh: Bool = false) {
        for task in loads.values { task.cancel() }
        loads.removeAll()
        merge?.cancel()
        let window = UsageWindow(days: overview.days)
        overview.range.isHidden = showingLimits
        pending = Set(included.map(\.id))
        failures.removeAll()
        overview.partialResults(nil)
        limits.removeAll()
        summaries.removeAll()
        if !refresh {
            report = nil
            overview.reset()
            resizeOverview()
            if showingLimits { showLimits() }
            else { sections = [Section(nil, [Row(String(localized: "Loading usage…"))])] }
        }
        for host in included { load(host, window: window, refresh: refresh) }
    }

    private func load(_ host: Machine, window: UsageWindow, refresh: Bool) {
        loads[host.id]?.cancel()
        loads[host.id] = Task { [weak self, showingLimits] in
            do {
                if await host.rpc.connectedSocketID == nil {
                    if refresh { await host.rpc.wake() }
                    guard !Task.isCancelled else { return }
                    self?.failures[host.id] = String(localized: "Offline")
                    self?.update(host, window: window)
                    // An inactive machine can still be reconnecting when Usage opens.
                    for await state in await host.rpc.statusUpdates(connect: false) {
                        if state == .closed || Task.isCancelled { return }
                        if state == .connected { break }
                    }
                    guard !Task.isCancelled, self != nil else { return }
                    self?.failures[host.id] = nil
                }
                if showingLimits {
                    guard host.canReadProviders else { throw ComposerProblem("No permission to read usage limits.") }
                    let events = try await host.rpc.stream("subscribeServerConfig", [
                        "omitKeybindings": true, "usageLimitSources": true,
                        "workspaceSnapshotsOnDemand": true, "providerCatalogsOnDemand": true,
                        "providerCatalogDigests": true
                    ]) { ($0, $1) }
                    if refresh {
                        _ = try await host.rpc.call("server.refreshProviders", ["limitsOnly": true, "omitProviders": true])
                    }
                    var config = ServerConfiguration()
                    for try await (event, source) in events {
                        guard !Task.isCancelled, let self else { return }
                        guard config.apply(event, from: source) else { continue }
                        limits[host.id] = config.value
                        update(host, window: window)
                    }
                } else {
                    var input = window.request
                    input["awaitRefresh"] = .bool(refresh)
                    input["provisional"] = .bool(!refresh)
                    while !Task.isCancelled {
                        let value = try await host.rpc.call("server.getUsageSummary", input)
                        guard !Task.isCancelled, let self else { return }
                        guard let version = value["contractVersion"].int, (4...6).contains(version) else {
                            throw EnvironmentAuthError.incompatibleServer
                        }
                        summaries[host.id] = value
                        update(host, window: window)
                        guard input["awaitRefresh"] != true,
                              value["sources"].array?.contains(where: { $0["refreshing"] == true }) == true else { break }
                        input["awaitRefresh"] = true
                        input["provisional"] = false
                    }
                }
            } catch {
                guard !Task.isCancelled, let self else { return }
                failures[host.id] = error.localizedDescription
                update(host, window: window)
            }
        }
    }

    private func retry(_ host: Machine) {
        guard failures.removeValue(forKey: host.id) != nil else { return }
        pending.insert(host.id)
        if showingLimits { showLimits() }
        else { renderSections(selected: overview.chart.selected) }
        load(host, window: report?.window ?? UsageWindow(days: overview.days), refresh: true)
    }

    private func update(_ host: Machine, window: UsageWindow) {
        pending.remove(host.id)
        if pending.isEmpty {
            refreshControl?.endRefreshing()
            configureMachines()
        }
        if showingLimits { showLimits(); return }
        merge?.cancel()
        merge = Task { [weak self, summaries] in
            let result = await UsageReport.merge(summaries, window: window)
            guard !Task.isCancelled, let self else { return }
            report = result
            selectProvider(provider)
        }
    }

    private var statusRows: [Row] {
        included.compactMap { host in
            if let error = failures[host.id] {
                return Row(host.name, detail: error, symbol: "arrow.clockwise", color: .systemOrange) { [weak self] in
                    self?.retry(host)
                }
            }
            guard pending.contains(host.id) else { return nil }
            return Row(host.name, detail: String(localized: "Loading usage…"))
        }
    }

    private func providerRow(_ host: Machine, id: String, name: String, detail: String?) -> Row {
        guard host.canReadProviders else { return Row(name, detail: detail) }
        return Row(name, detail: detail, accessory: .disclosure) { [weak self] in
            guard let self else { return }
            reviewedAccess = true
            let page = ServerSettingsViewController(rpc: host.rpc, environment: host.environment, providerID: id)
            navigationController?.pushViewController(page, animated: true)
        }
    }

    private func showLimits() {
        let now = Date()
        var available: [(remaining: Int, section: Section)] = []
        var notices: [Section] = []
        for host in included {
            guard failures[host.id] == nil, host.canReadProviders else { continue }
            let config = limits[host.id] ?? .null
            // A provider snapshot arrives before the first quota-source event. Keep the
            // workspace readings in view until the new subscription has both.
            let loadingSources = config["environment"]["capabilities"]["usageLimitSources"] == true
                && config["usageLimitSources"] == .null
            if pending.contains(host.id) || loadingSources {
                let windows = host.currentLimits().filter { $0.isCurrent(at: now) }.sorted { $0.remaining < $1.remaining }
                if let first = windows.first {
                    var rows: [Row] = []
                    var provider: String?
                    for window in windows {
                        if window.provider != provider {
                            rows.append(Row(window.provider))
                            provider = window.provider
                        }
                        rows.append(ServerSettingsViewController.quotaRow(window))
                    }
                    available.append((first.remaining, Section(host.name, rows)))
                    continue
                }
            }
            guard config != .null else { continue }
            var accounts: [(remaining: Int, rows: [Row])] = []
            var other: [Row] = []
            func add(_ title: Row, _ data: JSON, checkedAt: Date? = nil, active: Bool) {
                let quota = ServerSettingsViewController.quota(data, checkedAt: checkedAt, now: now)
                guard !quota.rows.isEmpty else { return }
                if active, let remaining = quota.remaining {
                    accounts.append((remaining, [title] + quota.rows))
                } else {
                    other.append(title)
                    other += quota.rows
                }
            }
            for item in config["providers"].array ?? [] {
                guard let id = item["instanceId"].string else { continue }
                let name = item["displayName"].string ?? host.labels[id] ?? UsageProvider.name(id)
                let detail = item["auth"]["email"].string ?? item["auth"]["label"].string
                let active = item["auth"]["status"] != "unauthenticated" && item["enabled"] != false
                    && item["installed"] != false && item["availability"] != "unavailable"
                add(providerRow(host, id: id, name: name, detail: detail), item["usageLimits"], active: active)
            }
            for source in config["usageLimitSources"].array ?? [] {
                let error = source["error"].string
                if let error { other.append(Row(error, color: .systemOrange)) }
                for account in source["accounts"].array ?? [] {
                    let name = account["driver"].string.map(UsageProvider.name) ?? source["label"].string ?? host.name
                    let details = [account["email"].string, account["plan"].string].compactMap { $0 }
                    add(Row(name, detail: details.isEmpty ? nil : details.joined(separator: " · ")),
                        account["usageLimits"], active: error == nil)
                }
                for account in source["quotaAccounts"].array ?? [] {
                    let name = source["label"].string ?? host.name
                    let accountName = account["label"].string
                    add(Row(name, detail: accountName == name ? nil : accountName), account,
                        checkedAt: source["checkedAt"].workspaceDate, active: error == nil)
                }
            }
            accounts.sort { $0.remaining < $1.remaining }
            if let first = accounts.first {
                available.append((first.remaining, Section(host.name, accounts.flatMap(\.rows))))
            } else if other.isEmpty {
                other.append(Row(String(localized: "No usage limits reported.")))
            }
            if !other.isEmpty { notices.append(Section(host.name, other)) }
        }
        let status = statusRows
        if !status.isEmpty { notices.insert(Section(nil, status), at: 0) }
        sections = available.sorted { $0.remaining < $1.remaining }.map(\.section) + notices
    }

    private func selectProvider(_ provider: String?) {
        guard let report else { return }
        self.provider = provider
        let all = String(localized: "All providers")
        var options = Set(report.all.providers.keys)
        if let provider { options.insert(provider) }
        let actions = ([nil] + options.sorted().map(Optional.some)).map { id in
            UIAction(title: id.map(UsageProvider.name) ?? all, state: id == provider ? .on : .off) { [weak self] _ in
                self?.selectProvider(id)
            }
        }
        var button = UIButton.Configuration.plain()
        button.title = provider.map(UsageProvider.name) ?? all
        button.image = UIImage(systemName: "line.3.horizontal.decrease.circle")
        button.imagePadding = 6
        overview.filter.configuration = button
        overview.filter.menu = UIMenu(options: .singleSelection, children: actions)
        overview.filter.isHidden = provider == nil && options.count < 2
        usage = provider == nil ? report.all : TokenUsage(report.records, provider: provider)
        render(selected: nil)
    }

    private func render(selected: Int?) {
        guard let report else { return }
        overview.configure(usage, window: report.window, metric: metric, selected: selected)
        renderSections(selected: selected)
    }

    private func renderSections(selected: Int?) {
        guard let report else { return }
        let data = selected.map { TokenUsage(report.records, provider: provider, period: report.window.periods[$0].key) } ?? usage
        var result: [Section] = []
        let status = statusRows
        let missing = included.compactMap { host -> String? in
            if let failure = failures[host.id] { return host.name + " · " + failure }
            return pending.contains(host.id) ? host.name + " · " + String(localized: "Loading usage…") : nil
        }
        overview.partialResults(data.total.active && !missing.isEmpty ? missing.joined(separator: "\n") : nil)
        resizeOverview()
        if !status.isEmpty { result.append(Section(nil, status)) }
        let requests = report.records.access.compactMap { access -> Row? in
            guard let host = machines.first(where: { $0.id == access.machine }) else { return nil }
            return providerRow(host, id: access.instance, name: host.labels[access.instance] ?? UsageProvider.name(access.instance),
                               detail: host.name)
        }
        if !requests.isEmpty { result.append(Section(String(localized: "Review usage access"), requests)) }
        if summaries.isEmpty { sections = result; return }
        guard data.total.active else {
            result.append(Section(nil, [Row(String(localized: "No activity in this period."), symbol: "chart.bar")],
                                  footer: data.notices.isEmpty ? nil : data.notices.joined(separator: "\n")))
            sections = result
            return
        }

        let notes = [String(localized: "Costs use provider reports or model prices. They can differ from your bill.")] + data.notices
        func share(_ title: String, provider: String, value: TokenUsage.Total) -> Row {
            let sum = metric.value(data.total)
            let fraction = sum > 0 ? metric.value(value) / sum : 0
            let amounts = metric == .cost ? [value.amount, value.tokenCount] : [value.tokenCount, value.amount]
            let known = sum > 0 && !(metric == .cost && value.unknownCost)
            let percent = percent(fraction)
            let portion = metric == .cost ? String(localized: "\(percent) of cost") : String(localized: "\(percent) of tokens")
            let details = known ? [portion] + amounts : amounts
            return Row(title, detail: details.joined(separator: " · "), symbol: "circle.fill",
                       color: UsageProvider.color(provider), accessory: known ? .meter(100 * fraction) : .none)
        }
        let providers = metric.ranked(data.providers).map { share(UsageProvider.name($0.key), provider: $0.key, value: $0.value) }
        result.append(Section(String(localized: "Providers"), providers, footer: notes.joined(separator: "\n")))
        let models = metric.ranked(data.models).map { model, value in
            share("\(UsageProvider.name(model.provider)) / \(model.name)", provider: model.provider, value: value)
        }
        result.append(Section(String(localized: "By model"), models))
        result.append(totals(data, hourly: report.window.hourly, selected: selected != nil))
        result += costs(data)
        sections = result
    }

    private func totals(_ data: TokenUsage, hourly: Bool, selected: Bool) -> Section {
        var rows: [Row] = []
        if !selected {
            let average = data.activeAverage.formatted()
            let detail = hourly ? String(localized: "\(average) per active hour") : String(localized: "\(average) per active day")
            rows.append(Row(String(localized: "Processed tokens"), detail: detail))
            if data.sessions > 0 { rows.append(Row(String(localized: "Sessions"), detail: data.sessions.formatted())) }
        }
        let cached = percent(data.cachedShare)
        let output = data.output.formatted(), reasoning = data.reasoning.formatted()
        rows += [
            Row(String(localized: "Cached input"), detail: String(localized: "\(data.cached.formatted()) · \(cached) of observed input")),
            Row(String(localized: "Uncached input"), detail: data.uncached.formatted()),
            Row(String(localized: "Cache writes"), detail: data.written.formatted()),
            Row(String(localized: "Output"), detail: String(localized: "\(output) · \(reasoning) for reasoning")),
            Row(String(localized: "Cache savings"), detail: data.savings.formatted(.currency(code: "USD")))
        ]
        if data.total.unpriced {
            let share = percent(Double(data.total.unpricedRecords) / Double(data.total.records))
            rows.append(Row(String(localized: "Unpriced"), detail: String(localized: "\(share) of records")))
        }
        return Section(String(localized: "Totals"), rows)
    }

    private func costs(_ data: TokenUsage) -> [Section] {
        guard data.total.cost > 0 else { return [] }
        func rows(_ items: [(String, Double)]) -> [Row] {
            items.compactMap { title, cost in
                guard cost > 0 else { return nil }
                return Row(title, detail: cost.formatted(.currency(code: "USD")), accessory: .meter(100 * cost / data.total.cost))
            }
        }
        let types = rows([(String(localized: "Input"), data.inputCost), (String(localized: "Cache read"), data.readCost),
                          (String(localized: "Cache write"), data.writeCost), (String(localized: "Output"), data.outputCost),
                          (String(localized: "Other"), data.other)])
        var result = types.isEmpty ? [] : [Section(String(localized: "Cost by type"), types)]
        if data.fast + data.ultrafast > 0 {
            let speeds = rows([(String(localized: "Standard"), data.standard), (String(localized: "Fast"), data.fast),
                               (String(localized: "Ultrafast"), data.ultrafast)])
            let premium = data.premium.formatted(.currency(code: "USD"))
            result.append(Section(String(localized: "Cost by speed"), speeds, footer: String(localized: "\(premium) premium")))
        }
        return result
    }

    private func percent(_ fraction: Double) -> String {
        let format = FloatingPointFormatStyle<Double>.Percent().precision(.fractionLength(0...1))
        if fraction > 0 && fraction < 0.001 { return "<" + 0.001.formatted(format) }
        if fraction < 1 && fraction > 0.999 { return ">" + 0.999.formatted(format) }
        return fraction.formatted(format)
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = super.tableView(tableView, cellForRowAt: indexPath)
        let row = sections[indexPath.section].rows[indexPath.row]
        if row.symbol == "circle.fill", var content = cell.contentConfiguration as? UIListContentConfiguration {
            content.textProperties.color = .label
            content.imageProperties.preferredSymbolConfiguration = .init(pointSize: 10)
            cell.contentConfiguration = content
            (cell.accessoryView as? UIProgressView)?.progressTintColor = row.color
        }
        return cell
    }
}
