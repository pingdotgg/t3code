import UIKit

private struct UsageReport: Sendable {
    let window: UsageWindow
    let summary: JSON
    let all: TokenUsage

    init(rpc: RPCClient, window: UsageWindow, refresh: Bool) async throws {
        self.window = window
        var input = window.request
        input["awaitRefresh"] = .bool(refresh)
        summary = try await rpc.call("server.getUsageSummary", input)
        all = TokenUsage(summary)
    }
}

final class TokenUsageViewController: SettingsList {
    var onProvider: ((String) -> Void)?
    var providerLabel: ((String) -> String)?
    private let rpc: RPCClient
    private let overview = UsageOverview()
    private var measuredWidth: CGFloat?
    private var metric: TokenUsage.Metric { overview.metric.selectedSegmentIndex == 0 ? .cost : .tokens }
    private var provider: String?
    private var report: UsageReport?
    private var usage = TokenUsage(.null)
    private var load: Task<Void, Never>?
    private var reviewedAccess = false

    init(rpc: RPCClient) {
        self.rpc = rpc
        super.init(style: .insetGrouped)
        title = String(localized: "Usage")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { load?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.resizeOverview()
            self.tableView.reloadData()
        }
        overview.range.addAction(UIAction { [weak self] _ in self?.fetch() }, for: .valueChanged)
        overview.metric.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            render(selected: overview.chart.selected)
        }, for: .valueChanged)
        overview.onSelection = { [weak self] index in self?.renderSections(selected: index) }
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.fetch(refresh: true) }, for: .valueChanged)
        fetch()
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
        if reviewedAccess {
            reviewedAccess = false
            fetch(refresh: true)
        }
    }

    private func hideSummary() {
        report = nil
        overview.reset()
        resizeOverview()
    }

    private func fetch(refresh: Bool = false) {
        load?.cancel()
        let next = UsageWindow(days: overview.days)
        if !refresh {
            hideSummary()
            sections = [Section(nil, [Row(String(localized: "Loading usage…"))])]
        }
        load = Task { [weak self, rpc] in
            defer { if !Task.isCancelled { self?.refreshControl?.endRefreshing() } }
            do {
                let result = try await UsageReport(rpc: rpc, window: next, refresh: refresh)
                guard !Task.isCancelled else { return }
                self?.show(result)
                if !refresh && result.summary["sources"].array?.contains(where: { $0["refreshing"].bool == true }) == true {
                    let fresh = try await UsageReport(rpc: rpc, window: next, refresh: true)
                    guard !Task.isCancelled else { return }
                    self?.show(fresh)
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                hideSummary()
                sections = [Section(nil, [Row(String(localized: "Try again"), detail: error.localizedDescription,
                                             symbol: "arrow.clockwise") { [weak self] in self?.fetch(refresh: true) }])]
            }
        }
    }

    private func show(_ result: UsageReport) {
        report = result
        selectProvider(provider)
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
        usage = provider == nil ? report.all : TokenUsage(report.summary, provider: provider)
        render(selected: nil)
    }

    private func render(selected: Int?) {
        guard let report else { return }
        overview.configure(usage, window: report.window, metric: metric, selected: selected)
        renderSections(selected: selected)
    }

    private func renderSections(selected: Int?) {
        guard let report else { return }
        resizeOverview()
        let data = selected.map { TokenUsage(report.summary, provider: provider, period: report.window.periods[$0].key) } ?? usage
        var result: [Section] = []
        if !data.accessRequests.isEmpty {
            let requests = data.accessRequests.map { id in
                let name = providerLabel?(id) ?? id
                guard onProvider != nil else { return Row(name) }
                return Row(name, accessory: .disclosure) { [weak self] in
                    self?.reviewedAccess = true
                    self?.onProvider?(id)
                }
            }
            result.append(Section(String(localized: "Review usage access"), requests))
        }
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
