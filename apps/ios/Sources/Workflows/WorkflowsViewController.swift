import SafariServices
import UIKit

extension SettingsList {
    func openWorkflowThread(_ id: String, rpc: RPCClient, onOpen: ((ThreadSummary) -> Void)?) {
        Task { [weak self] in
            do {
                let family = try await rpc.call("orchestration.getThreadFamily", ["threadId": .string(id)])
                guard let self, viewIfLoaded?.window != nil else { return }
                guard let row = family["threads"].array?.first(where: { $0["id"].string == id }),
                      let thread = ThreadSummary(wire: row) else {
                    failure(String(localized: "This thread is no longer available."))
                    return
                }
                onOpen?(thread)
            } catch { self?.failure(error.localizedDescription) }
        }
    }
}

// Run IDs and updates belong to one machine, including when two machines use the same ID.
@MainActor
private final class WorkflowFeed {
    typealias Section = SettingsList.Section
    typealias Row = SettingsList.Row

    weak var owner: WorkflowsViewController?
    let rpc: RPCClient
    let environment: SavedEnvironment
    let name: String?
    var canOperate: Bool { environment.permissions.contains("orchestration:operate") }
    private(set) var runs = WorkflowRuns()
    private var stream: Task<Void, Never>?
    private var problem: String?
    var loading: Bool { !live && problem == nil }
    private(set) var live = false

    init(rpc: RPCClient, environment: SavedEnvironment, name: String?) {
        self.rpc = rpc
        self.environment = environment
        self.name = name
    }

    deinit { stream?.cancel() }

    var interruption: Section? {
        guard !live else { return nil }
        guard let problem else {
            return Section(name, [Row(String(localized: "Loading workflows…"), color: .secondaryLabel)])
        }
        return Section(name, [Row(String(localized: "Try again"), detail: problem, color: .systemOrange) { [weak self] in
            guard let self else { return }
            subscribe()
            owner?.changed(self)
        }])
    }

    func subscribe() {
        stream?.cancel()
        problem = nil
        live = false
        stream = Task { [weak self, rpc] in
            do {
                try await WorkflowRuns.follow(rpc) { [weak self] state in
                    guard let self, !Task.isCancelled else { return }
                    runs = state
                    live = true
                    owner?.changed(self)
                }
                guard !Task.isCancelled else { return }
                self?.problem = String(localized: "Workflow updates stopped.")
            } catch {
                guard !Task.isCancelled else { return }
                self?.problem = error.localizedDescription
            }
            guard let self else { return }
            live = false
            owner?.changed(self)
        }
    }

    func runRow(_ id: String) -> Row {
        let run = runs.runs[id] ?? .null
        let pending = runs.needsYou.contains(id)
        let status = pending && run["status"] != "paused" ? String(localized: "Needs you") : WorkflowContent.status(run["status"])
        let line = [run["workflow"].string, status, runs.updated[id]].compactMap { $0 }.joined(separator: " · ")
        let progress = runs.questions[id]?.values.first?["request"]["title"].string ?? WorkflowContent.preview(run) ?? run["progress"]["step"]["name"].string
        let detail = [line, progress.map { String($0.prefix(140)) }].compactMap { $0 }.joined(separator: "\n")
        let icon = pending ? "exclamationmark.circle" : run["endedAt"] == .null ? "play.circle" : "clock.arrow.circlepath"
        return Row(run["title"].string ?? id, detail: detail, symbol: icon, color: pending ? .systemOrange : .label, accessory: .disclosure) { [weak self] in
            guard let self, let navigationController = owner?.navigationController else { return }
            if let open = navigationController.viewControllers.first(where: {
                guard let page = $0 as? WorkflowRunViewController else { return false }
                return page.list === self && page.id == id
            }) {
                navigationController.popToViewController(open, animated: true)
            } else {
                navigationController.pushViewController(WorkflowRunViewController(list: self, id: id), animated: true)
            }
        }
    }
}

final class WorkflowsViewController: SettingsList {
    var onOpenThread: ((_ environmentID: String, _ threadID: String) -> Void)?
    private let feeds: [WorkflowFeed]
    private let tabs = UISegmentedControl(items: [String(localized: "Needs you"), String(localized: "Running"), String(localized: "All")])
    private var deferredRefresh = false
    private var choosingInitialTab = true
    private var skipped = false
    private var kind: String?

    init(machines: [WorkspaceController]) {
        let environments = machines.map(\.environment)
        feeds = machines.map {
            let name = machines.count > 1 ? MachineInbox.name($0.environment, among: environments) : nil
            return WorkflowFeed(rpc: $0.rpc, environment: $0.environment, name: name)
        }
        super.init(style: .plain)
        title = String(localized: "Workflows")
        for feed in feeds { feed.owner = self }
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tabs.addAction(UIAction { [weak self] _ in
            self?.choosingInitialTab = false
            self?.render()
        }, for: .valueChanged)
        let header = UIView(frame: CGRect(x: 0, y: 0, width: tableView.bounds.width, height: 50))
        header.addSubview(tabs)
        tabs.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            tabs.leadingAnchor.constraint(equalTo: header.layoutMarginsGuide.leadingAnchor),
            tabs.trailingAnchor.constraint(equalTo: header.layoutMarginsGuide.trailingAnchor),
            tabs.centerYAnchor.constraint(equalTo: header.centerYAnchor)
        ])
        tableView.tableHeaderView = header
        for feed in feeds { feed.subscribe() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        render()
    }

    private var openRun: WorkflowRunViewController? {
        navigationController?.viewControllers.reversed().compactMap { $0 as? WorkflowRunViewController }.first
    }

    fileprivate func changed(_ feed: WorkflowFeed) {
        if let run = openRun {
            guard run.list === feed else { return }
            if feed.live { run.updated(feed.runs.changed) } else { run.render() }
        } else if navigationController?.topViewController === self, !feed.live || feed.runs.changed?.isEmpty != true {
            if tableView.isDragging || tableView.isDecelerating { deferredRefresh = true }
            else { render() }
        }
    }

    override func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        if tabs.selectedSegmentIndex >= 0 { choosingInitialTab = false }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate && deferredRefresh { render() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        if deferredRefresh { render() }
    }

    private func render() {
        deferredRefresh = false
        if choosingInitialTab, feeds.contains(where: \.live) {
            let attention = feeds.contains { !$0.runs.needsYou.isEmpty }
            let running = feeds.contains { !$0.runs.listed(.running, kind: nil, skipped: false).isEmpty }
            tabs.selectedSegmentIndex = attention ? 0 : running ? 1 : 2
            choosingInitialTab = feeds.contains(where: \.loading)
        }
        guard let tab = WorkflowRuns.Tab(rawValue: tabs.selectedSegmentIndex) else {
            sections = feeds.compactMap(\.interruption)
            return
        }
        var filters: [UIAction] = []
        if tab == .all {
            filters.append(UIAction(title: String(localized: "Show skipped"), state: skipped ? .on : .off) { [weak self] _ in
                self?.skipped.toggle()
                self?.render()
            })
        } else if tab == .attention {
            let labels = Set(feeds.flatMap { $0.runs.questionKinds.values.flatMap { $0 } }).union([kind].compactMap { $0 })
            if !labels.isEmpty {
                for key in [nil] + labels.sorted().map(Optional.some) {
                    let label = key.map { value in
                        feeds.lazy.compactMap { $0.runs.kinds[value] }.first ?? String(localized: "Other")
                    } ?? String(localized: "All questions")
                    filters.append(UIAction(title: label, state: kind == key ? .on : .off) { [weak self] _ in
                        self?.kind = key
                        self?.render()
                    })
                }
            }
        }
        navigationItem.rightBarButtonItem = filters.isEmpty ? nil : UIBarButtonItem(
            image: UIImage(systemName: tab == .attention && kind != nil ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle"),
            menu: UIMenu(children: filters))
        navigationItem.rightBarButtonItem?.accessibilityLabel = String(localized: "Filter runs")
        var next: [Section] = []
        for feed in feeds {
            if let interruption = feed.interruption { next.append(interruption) }
            let rows = feed.runs.listed(tab, kind: kind, skipped: skipped).map(feed.runRow)
            if !rows.isEmpty { next.append(Section(feed.name, rows)) }
        }
        if next.isEmpty {
            let empty = tab == .attention ? String(localized: "Nothing needs your attention.") :
                tab == .running ? String(localized: "No running workflows.") : String(localized: "No workflow runs yet.")
            next.append(Section(nil, [Row(empty, color: .secondaryLabel)]))
        }
        sections = next
    }
}

private class WorkflowDetailList: SettingsList {
    private var pending: [Section]?

    func replace(_ next: [Section]) {
        if isViewLoaded && (tableView.isDragging || tableView.isDecelerating) {
            pending = next
        } else {
            pending = nil
            sections = next
        }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { applyPending() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        applyPending()
    }

    private func applyPending() {
        guard let pending else { return }
        self.pending = nil
        sections = pending
    }
}

private final class WorkflowStepViewController: WorkflowDetailList {
    let run: WorkflowRunViewController
    let name: String

    init(run: WorkflowRunViewController, name: String) {
        self.run = run
        self.name = name
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // The run below this page stops receiving detail updates while a child run is open.
        if isMovingToParent { run.render() }
        else { run.updated(nil) }
    }
}

private final class WorkflowRunViewController: WorkflowDetailList {
    let list: WorkflowFeed
    let id: String
    private var loaded: JSON?
    private var request: Task<Void, Never>?
    private weak var stepPage: WorkflowStepViewController?
    private var needsRefresh = false
    private var errorMessage: String?
    private var sending = false
    private var pendingReason: (question: JSON, choice: String, text: String)?
    private var canAct: Bool {
        list.canOperate && list.live && list.runs.runs[id]?["endedAt"] == .null && !sending
    }

    init(list: WorkflowFeed, id: String) {
        self.list = list
        self.id = id
        super.init(style: .insetGrouped)
        if #available(iOS 26.0, *) { navigationItem.subtitle = list.name }
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { request?.cancel() }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        refresh()
    }

    func updated(_ changed: Set<String>?) {
        refresh(showSnapshot: changed?.contains(id) ?? true)
    }

    private func refresh(showSnapshot: Bool = true) {
        if showSnapshot { render() }
        if let run = list.runs.runs[id], run["endedAt"] != .null,
           loaded?["run"]["updatedAt"] == run["updatedAt"], errorMessage == nil { return }
        // A running step can change without advancing the run's updatedAt.
        guard request == nil else { needsRefresh = true; return }
        request = Task { [weak self, rpc = list.rpc, id] in
            do {
                let value = try await rpc.call("workflows.get", ["runId": .string(id)])
                guard let self, !Task.isCancelled else { return }
                if loaded != value || errorMessage != nil {
                    loaded = value
                    errorMessage = nil
                    render()
                }
            } catch {
                self?.errorMessage = error.localizedDescription
                self?.render()
            }
            guard let self, !Task.isCancelled else { return }
            request = nil
            if needsRefresh { needsRefresh = false; refresh(showSnapshot: false) }
        }
    }

    private func recoveryRows(_ run: JSON) -> [Row] {
        guard run["status"] == "paused" else { return [] }
        if run["retired"].bool == true {
            return [Row(String(localized: "Register this workflow version again to resume."))]
        }
        var rows: [Row] = []
        if let retry = Self.date(run["resumesAt"]) { rows.append(Row(String(localized: "Next attempt"), detail: retry)) }
        if !list.canOperate {
            rows.append(Row(String(localized: "This connection can only read runs."), color: .secondaryLabel))
        } else if canAct {
            rows.append(Row(String(localized: "Resume now"), symbol: "play", color: .systemBlue) { [weak self] in
                guard let self, let current = list.runs.runs[id], current["status"] == "paused", current["retired"].bool != true,
                      current["updatedAt"] == run["updatedAt"] else { return }
                send("workflows.resume", ["runId": .string(id)])
            })
        }
        return rows
    }

    fileprivate func render() {
        let allSteps = loaded?["steps"].array ?? []
        let timeline = WorkflowContent.timeline(allSteps)
        let run = list.runs.runs[id] ?? loaded?["run"] ?? .null
        let current = loaded?["run"]["updatedAt"] == run["updatedAt"] && errorMessage == nil
        let paused = current ? WorkflowContent.pausedStep(run, steps: allSteps) : nil
        var notices = [list.interruption].compactMap { $0 }
        if sending { notices.append(Section(nil, [Row(String(localized: "Sending…"), color: .secondaryLabel)])) }
        if let errorMessage {
            notices.append(Section(nil, [Row(String(localized: "Retry loading steps"), detail: errorMessage, color: .systemOrange) { [weak self] in self?.refresh() }]))
        }
        if let page = stepPage {
            let group = timeline.first { steps in steps.contains { $0["name"].string == page.name } } ?? []
            page.title = group.count > 1 ? String(localized: "\(group.count) quick steps") : page.name
            var details = notices
            for step in group {
                var rows = stepRows(step)
                if let paused, step["name"].string == paused { rows += recoveryRows(run) }
                details.append(Section(group.count == 1 ? nil : step["name"].string, rows))
                if step["kind"] == "ask", step["status"] == "running",
                   let name = step["name"].string, let question = list.runs.questions[id]?[name] {
                    details.append(questionSection(question))
                }
            }
            if group.isEmpty { details.append(Section(nil, [Row(String(localized: "This step is no longer available."))])) }
            page.replace(details)
        }
        title = run["title"].string ?? String(localized: "Run")
        let state = [WorkflowContent.status(run["status"]), Self.date(run["endedAt"]) ?? Self.date(run["startedAt"]),
                     WorkflowContent.duration(run)].compactMap { $0 }.joined(separator: " · ")
        var summary = [Row(run["workflow"].string ?? title ?? "", detail: state)]
        if let paused {
            summary.append(Row(paused, detail: run["detail"].string, symbol: "exclamationmark.circle", color: .systemOrange,
                               accessory: .disclosure) { [weak self] in self?.showStep(paused) })
        } else if let detail = run["detail"].string {
            summary.append(Row(detail))
        }
        summary += recoveryRows(run)
        var next = notices + [Section(nil, summary)]
        for question in (list.runs.questions[id] ?? [:]).values.sorted(by: { ($0["askedAt"].string ?? "") < ($1["askedAt"].string ?? "") }) {
            next.append(questionSection(question))
        }
        if let parent = run["parentRunId"].string, list.runs.runs[parent] != nil {
            next.append(Section(String(localized: "Parent run"), [list.runRow(parent)], footer: run["parentStep"].string))
        }
        if let children = list.runs.children[id], !children.isEmpty {
            next.append(Section(String(localized: "Related runs"), children.map(list.runRow)))
        }
        let steps = timeline.map { group -> Row in
            let step = group[0]
            let name = step["name"].string ?? ""
            if group.count > 1 {
                let names = group.prefix(3).compactMap { $0["name"].string }.joined(separator: ", ")
                return Row(String(localized: "\(group.count) quick steps"), detail: group.count > 3 ? names + "…" : names,
                           symbol: "checklist", accessory: .disclosure) { [weak self] in self?.showStep(name) }
            }
            let question = step["kind"] == "ask" && step["status"] == "running" ? list.runs.questions[id]?[name] : nil
            let status = question == nil ? WorkflowContent.stepStatus(step) : String(localized: "Needs you")
            let kind = step["status"] == "running" && step["kind"] != "agent" ? nil : WorkflowContent.stepKind(step)
            let line = [status, kind, WorkflowContent.duration(step)].compactMap { $0 }.joined(separator: " · ")
            let wake = step["kind"] == "sleep" ? Self.date(step["detail"]) : nil
            let preview = question?["request"]["title"].string ?? wake ?? WorkflowContent.preview(step)
            let info = [line, preview].compactMap { $0 }.joined(separator: "\n")
            let icon = step["status"] == "completed" ? "checkmark.circle" : step["status"] == "failed" ? "xmark.circle" : "clock"
            return Row(name, detail: info, symbol: icon, color: question != nil || step["status"] == "failed" ? .systemOrange : .label,
                       accessory: .disclosure) { [weak self] in
                self?.showStep(name)
            }
        }
        if !steps.isEmpty { next.append(Section(String(localized: "Steps"), steps)) }
        var references = loaded?["references"].array ?? []
        let subject = run["subject"]
        if subject != .null, !references.contains(where: { $0["kind"] == subject["kind"] && $0["key"] == subject["key"] }) { references.insert(subject, at: 0) }
        if !references.isEmpty { next.append(Section(String(localized: "References"), references.map(reference))) }
        let results = outputRows(run["result"])
        if !results.isEmpty { next.append(Section(String(localized: "Result"), results)) }
        if canAct {
            next.append(Section(nil, [Row(String(localized: "Cancel run"), color: .systemRed) { [weak self] in self?.confirmCancellation() }]))
        }
        replace(next)
    }

    private func outputRows(_ value: JSON) -> [Row] {
        if let fields = value.object, !fields.isEmpty {
            return fields.keys.sorted().map { key in
                output(WorkflowContent.text(fields[key] ?? .null) ?? "", label: key)
            }
        }
        return WorkflowContent.text(value).map { [output($0)] } ?? []
    }

    private func output(_ text: String, label: String? = nil) -> Row {
        let prefix = text.prefix(400)
        if prefix.endIndex == text.endIndex {
            return Row(label ?? text, detail: label == nil ? String(localized: "Tap to copy") : text) {
                UIPasteboard.general.string = text
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            }
        }
        let preview = String(prefix) + "…"
        return Row(label ?? String(localized: "Show full output"), detail: preview, accessory: .disclosure) { [weak self] in
            let page = UIViewController()
            page.title = label ?? String(localized: "Output")
            let body = UITextView()
            body.backgroundColor = .black
            body.isEditable = false
            body.font = .preferredFont(forTextStyle: .body)
            body.adjustsFontForContentSizeCategory = true
            body.textContainerInset = .init(top: 12, left: 16, bottom: 12, right: 16)
            body.text = text
            page.view = body
            page.navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Copy"), primaryAction: UIAction { _ in
                UIPasteboard.general.string = text
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            })
            self?.navigationController?.pushViewController(page, animated: true)
        }
    }

    private func showStep(_ name: String) {
        let page = WorkflowStepViewController(run: self, name: name)
        stepPage = page
        navigationController?.pushViewController(page, animated: true)
    }

    private func stepRows(_ step: JSON) -> [Row] {
        let timing = [WorkflowContent.stepKind(step), Self.date(step["endedAt"]) ?? Self.date(step["startedAt"]),
                      WorkflowContent.duration(step)].compactMap { $0 }.joined(separator: " · ")
        var rows = [Row(WorkflowContent.stepStatus(step) ?? "", detail: timing, color: step["status"] == "failed" ? .systemOrange : .label)]
        if let attempts = step["attempts"].int, attempts > 1 { rows.append(Row(String(localized: "\(attempts) attempts"))) }
        let decision = WorkflowDecision(step)
        if step["kind"] == "sleep", let wake = Self.date(step["detail"]) {
            rows.append(Row(String(localized: "Wake time"), detail: wake))
        } else if decision == nil, let detail = step["detail"].string { rows.append(output(detail)) }
        for child in list.runs.children[id] ?? [] where list.runs.runs[child]?["parentStep"] == step["name"] {
            rows.append(list.runRow(child))
        }
        let live = step["status"] == "running" && list.runs.runs[id]?["endedAt"] == .null
        if let thread = threadRow(step, title: live ? String(localized: "Watch live") : String(localized: "Transcript")) { rows.append(thread) }
        if let said = step["said"].string { rows.append(output(said)) }
        if let decision {
            let date = decision.date?.formatted(date: .abbreviated, time: .shortened)
            let attribution = [decision.author, date].compactMap { $0 }.joined(separator: " · ")
            rows.append(Row(decision.title, detail: attribution, symbol: "person"))
            if let reason = decision.reason { rows.append(output(reason, label: String(localized: "Reason"))) }
        } else if step["result"] != step["said"] {
            rows += outputRows(step["result"])
        }
        let references = (loaded?["references"].array ?? []).filter { $0["steps"].array?.contains(step["name"]) == true }
        return rows + references.map(reference)
    }

    private func threadRow(_ target: JSON, title: String) -> Row? {
        guard let threadID = target["threadId"].string else { return nil }
        let host = target["environmentId"].string ?? list.environment.id
        let remote = host != list.environment.id
        return Row(title, detail: remote ? String(localized: "Open in another environment") : nil,
                   symbol: remote ? "arrow.up.forward" : "bubble.left", color: .systemBlue, accessory: .disclosure) { [weak list] in
            list?.owner?.onOpenThread?(host, threadID)
        }
    }

    private func reference(_ value: JSON) -> Row {
        let title = [value["title"].string, value["url"].string, value["kind"].string].compactMap { $0 }.first { !$0.isEmpty } ?? ""
        if value["kind"] == "thread", let row = threadRow(value["address"], title: title) { return row }
        if let item = WorkflowContent.review(value) {
            return Row(item.title, detail: item.subtitle, symbol: item.kind == .issue ? "circle.circle" : "arrow.triangle.pull",
                       accessory: .disclosure) { [weak self] in
                guard let self else { return }
                let page = ReviewDetailViewController(rpc: list.rpc, environment: list.environment, item: item)
                navigationController?.pushViewController(page, animated: true)
            }
        }
        return WorkflowContent.webURL(value["url"]).map { link(title, url: $0) } ?? Row(title)
    }

    private func link(_ title: String, url: URL) -> Row {
        Row(title, symbol: "arrow.up.right.square", color: .systemBlue) { [weak self] in
            self?.navigationController?.present(SFSafariViewController(url: url), animated: true)
        }
    }

    private func questionSection(_ question: JSON) -> Section {
        let request = question["request"]
        var rows = [Row(request["title"].string ?? question["name"].string ?? "", detail: request["data"]["body"].string)]
        for item in request["links"].array ?? [] {
            if let title = item["label"].string, let url = WorkflowContent.webURL(item["url"]) { rows.append(link(title, url: url)) }
        }
        if let thread = threadRow(question["thread"], title: String(localized: "Ask the agent first")) { rows.append(thread) }
        for choice in request["choices"].array?.compactMap(\.string) ?? [] {
            let option = request["choiceDetails"].array?.first { $0["value"].string == choice }
            let action: (() -> Void)? = canAct ? { [weak self] in self?.choose(choice, question: question) } : nil
            rows.append(Row(choice, detail: option?["description"].string, color: canAct ? .systemBlue : .secondaryLabel, action: action))
        }
        return Section(String(localized: "Needs you"), rows, footer: list.canOperate ? nil : String(localized: "This connection can only read runs."))
    }

    private func choose(_ choice: String, question: JSON) {
        func submit(_ reason: String) {
            guard let name = question["name"].string, list.runs.questions[id]?[name] == question else { return }
            guard let input = WorkflowContent.answer(question, choice: choice, reason: reason) else {
                report(String(localized: "Enter a reason for this answer."))
                return
            }
            pendingReason = (question, choice, reason)
            send("workflows.answer", input)
        }
        guard WorkflowContent.answer(question, choice: choice, reason: "") == nil else { submit(""); return }
        let alert = UIAlertController(title: choice, message: String(localized: "Why did you choose this answer?"), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        let sendAction = UIAlertAction(title: String(localized: "Send"), style: .default) { [weak alert] _ in
            submit(alert?.textFields?.first?.text ?? "")
        }
        let previous = pendingReason.flatMap { $0.question == question && $0.choice == choice ? $0.text : nil }
        sendAction.isEnabled = previous?.isEmpty == false
        alert.addAction(sendAction)
        alert.addTextField { [weak sendAction] field in
            field.placeholder = String(localized: "Reason")
            field.accessibilityLabel = field.placeholder
            field.text = previous
            field.addAction(UIAction { [weak field, weak sendAction] _ in
                sendAction?.isEnabled = field?.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            }, for: .editingChanged)
        }
        navigationController?.present(alert, animated: true)
    }

    private func confirmCancellation() {
        let alert = UIAlertController(title: String(localized: "Cancel this run?"),
                                      message: String(localized: "Its agents will stop. You cannot resume this run."), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Keep running"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Cancel run"), style: .destructive) { [weak self] _ in
            guard let self else { return }
            send("workflows.cancel", ["runId": .string(id)])
        })
        present(alert, animated: true)
    }

    private func send(_ method: String, _ input: JSON) {
        guard canAct else { return }
        sending = true
        render()
        Task {
            defer { sending = false; render() }
            do {
                _ = try await list.rpc.call(method, input)
                if method == "workflows.answer" { pendingReason = nil }
            } catch { report(error.localizedDescription) }
        }
    }

    private func report(_ message: String) {
        guard let page = navigationController?.topViewController as? WorkflowDetailList else { return }
        // A local server can reject the answer before the reason alert finishes closing.
        if let transition = navigationController?.presentedViewController?.transitionCoordinator,
           transition.animate(alongsideTransition: nil, completion: { _ in page.failure(message) }) { return }
        page.failure(message)
    }
}
