import UIKit

final class AgentBar: UIStackView {
    private weak var host: ChatController?
    private weak var sheet: UINavigationController?
    private var openThread: ((String) -> Void)?
    private let parent = UIButton(type: .system)
    private let work = UIButton(type: .system)
    private(set) var roster: AgentRoster?
    private(set) var stopping = Set<AgentStop>()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isHidden = true
        axis = .horizontal
        spacing = 6
        for button in [parent, work] {
            button.isHidden = true
            let height = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
            height.priority = .defaultHigh
            height.isActive = true
            addArrangedSubview(button)
        }
        parent.accessibilityIdentifier = "agents.parent"
        work.accessibilityIdentifier = "agents.work"
        parent.addAction(UIAction { [weak self] _ in
            if let id = self?.roster?.source.parent { self?.openThread?(id) }
        }, for: .touchUpInside)
        work.addAction(UIAction { [weak self] _ in self?.present() }, for: .touchUpInside)
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError() }

    func configure(host: ChatController, openThread: @escaping (String) -> Void) {
        self.host = host
        self.openThread = openThread
    }

    func update(detail: ThreadDetail?, canOperate: Bool, catalog: ProviderCatalog? = nil) {
        guard let detail else {
            roster = nil
            isHidden = true
            refreshSheet()
            return
        }
        let source = AgentSource(detail: detail, canOperate: canOperate, catalog: catalog)
        guard roster?.source != source else { return }
        let next = AgentRoster(source, items: detail.items)
        roster = next
        parent.isHidden = source.parent == nil
        if source.parent != nil { style(parent, String(localized: "Open parent"), "arrow.turn.up.left") }
        let count = next.current.count
        let active = next.current.filter(\.active).count
        var labels: [String] = []
        if count > 0 {
            labels.append(active > 0 ? String(localized: "Agents · \(active)/\(count) working") : String(localized: "Agents · \(count)"))
        }
        if !next.background.isEmpty { labels.append(String(localized: "Background work · \(next.background.count)")) }
        if source.inspect { labels.append(String(localized: "Work log")) }
        work.isEnabled = !labels.isEmpty
        if source.native && labels.isEmpty { labels.append(String(localized: "Read only")) }
        work.isHidden = labels.isEmpty
        if !labels.isEmpty {
            style(work, labels.joined(separator: "   "), count > 0 ? "person.2" : source.native ? "text.alignleft" : "terminal")
        }
        isHidden = parent.isHidden && work.isHidden
        refreshSheet()
    }

    private func style(_ button: UIButton, _ title: String, _ icon: String) {
        guard button.configuration?.title != title else { return }
        var config = UIButton.Configuration.plain()
        config.title = title
        config.titleLineBreakMode = .byTruncatingTail
        config.image = UIImage(systemName: icon)
        config.imagePadding = 6
        config.baseForegroundColor = .label
        config.preferredSymbolConfigurationForImage = .init(textStyle: .subheadline)
        config.buttonSize = .small
        button.configuration = config
    }

    func present() {
        guard let roster else { return }
        if roster.source.inspect && roster.all.isEmpty && roster.background.isEmpty {
            openLog()
        } else {
            show(AgentPanel(bar: self))
        }
    }

    func open(_ item: TimelineItem) {
        guard item.raw["type"] == "subagent", let record = AgentRecord(item.raw) else { return }
        let local = item.raw["threadId"].string == roster?.source.id
        open(local ? roster?.all.first { $0.id == record.id } ?? record : record)
    }

    func open(_ record: AgentRecord) {
        if !record.workflow, let destination = record.destination { open(destination) }
        else { show(AgentPanel(bar: self, selected: record)) }
    }

    func open(_ destination: AgentThread) {
        let open: () -> Void
        switch destination {
        case .local(let id):
            guard let openThread else { return }
            open = { openThread(id) }
        case let .linked(environment, thread, label):
            guard let parent = host else { return }
            open = { [weak parent] in
                guard let parent, let workspace = parent.workspace else { return }
                let child = LinkedAgentViewController(rpc: parent.rpc, environment: environment, thread: thread, label: label)
                workspace.openLinkedAgent(child, from: parent)
            }
        }
        if let sheet, let workspace = host?.workspace, workspace.ownsInspector(sheet) {
            workspace.leaveTool(sheet, completion: open)
        } else if let sheet { sheet.dismiss(animated: true, completion: open) }
        else { open() }
    }

    func openLog() {
        guard let rpc = host?.rpc, let source = roster?.source, source.inspect else { return }
        show(AgentLogController(rpc: rpc, threadID: source.id))
    }

    func show(_ controller: UIViewController) {
        if let sheet {
            sheet.pushViewController(controller, animated: true)
            if let presentation = sheet.sheetPresentationController {
                presentation.animateChanges { presentation.selectedDetentIdentifier = .large }
            }
            return
        }
        if let chat = host, let workspace = chat.workspace,
           workspace.chat === chat && workspace.canShowInspector {
            workspace.showInspector(controller)
            sheet = controller.navigationController
            return
        }
        let navigation = UINavigationController(rootViewController: controller)
        navigation.sheetPresentationController?.detents = [.medium(), .large()]
        if !(controller is AgentPanel) { navigation.sheetPresentationController?.selectedDetentIdentifier = .large }
        navigation.sheetPresentationController?.prefersGrabberVisible = true
        controller.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak navigation] _ in
            navigation?.dismiss(animated: true)
        })
        sheet = navigation
        host?.present(navigation, animated: true)
    }

    private func refreshSheet() {
        for case let panel as AgentPanel in sheet?.viewControllers ?? [] where panel.isViewLoaded { panel.refresh() }
    }

    func confirm(_ target: AgentStop, name: String, from source: UIViewController) {
        guard !stopping.contains(target) else { return }
        guard let host, let commands = host.liveCommands else {
            source.reportFailure(RPCSubscription.changed)
            return
        }
        // Paged and archived children can be missing from the inbox. Resolve the turn
        // before confirmation, then send that same ID even if the agent starts another.
        if case .child(_, _, _, let id) = target {
            stopping.insert(target)
            refreshSheet()
            Task { [weak source] in
                defer { self.stopping.remove(target); self.refreshSheet() }
                do {
                    let child = try await host.data.lookupThread(id)
                    guard let source, source.viewIfLoaded?.window != nil, source.presentedViewController == nil else { return }
                    self.showStop(target, name: name, from: source, commands: commands, child: child)
                } catch {
                    if source?.viewIfLoaded?.window != nil { source?.reportFailure(error) }
                }
            }
        } else {
            showStop(target, name: name, from: source, commands: commands, child: nil)
        }
    }

    private func canStop(_ target: AgentStop, using commands: ChatCommands, from source: UIViewController) -> Bool {
        guard let subscription = commands.subscription, host?.activeSubscription == subscription else {
            source.reportFailure(RPCSubscription.changed)
            return false
        }
        guard roster?.permits(target) == true else {
            source.reportFailure(ComposerProblem("The work changed. Check the agent before you stop it."))
            return false
        }
        return true
    }

    private func showStop(_ target: AgentStop, name: String, from source: UIViewController,
                          commands: ChatCommands, child: ThreadSummary?) {
        guard canStop(target, using: commands, from: source), let host else { return }
        let destination: String
        if let child {
            let project = host.workspace?.project(child.projectId)?.title
            destination = visibleApprovalText([host.machineName, project, child.branch].compactMap { $0 }.joined(separator: " · "))
        } else { destination = host.checkoutLabel }
        // A queued follow-up can be the latest run while an earlier run waits for input.
        let childRun = child?.activeRunId ?? child?.raw["waitingRunId"].string
            ?? (child?.status == "waiting" ? child?.raw["latestRunId"].string : nil)
        let title: String
        let message: String
        switch target {
        case .background:
            title = String(localized: "Stop work in this thread?")
            message = String(localized: "This stops all background work, the current turn, and its delegated tasks.")
        case .workflow:
            title = String(localized: "Stop workflow?")
            message = String(localized: "This stops every running agent in \(name).")
        case .child, .native:
            title = String(localized: "Stop agent?")
            message = name
        }
        let alert = source.paneConfirmation(title: title, message: destination + "\n" + visibleApprovalText(message))
        alert.addAction(UIAlertAction(title: String(localized: "Stop"), style: .destructive) { [weak self, weak source] _ in
            guard let self, let source, !stopping.contains(target),
                  canStop(target, using: commands, from: source), let workspace = self.host?.workspace else { return }
            stopping.insert(target)
            let catalog = workspace.catalogReady ? workspace.catalog : nil
            refreshSheet()
            Task { [weak source] in
                defer { self.stopping.remove(target); self.refreshSheet() }
                do { try await target.send(using: commands, catalog: catalog, childRun: childRun) }
                catch {
                    guard let source else { return }
                    let failure = source.paneAlert(title: String(localized: "Couldn’t stop work"),
                                                    message: error.localizedDescription)
                    failure.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                    source.present(failure, animated: true)
                }
            }
        })
        source.present(alert, animated: true)
    }
}
