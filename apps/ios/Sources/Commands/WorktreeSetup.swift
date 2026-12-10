import UIKit

private struct WorktreeSetup {
    let phase: String
    let attempt: String?
    let sequence: Int
    let stages: [JSON]
    let endedAt: Date?
    let script: String?
    let error: String?

    init?(_ value: JSON, thread: String) {
        guard value["threadId"].string == thread, let phase = value["phase"].string,
              ["running", "done", "failed", "cancelled"].contains(phase),
              let sequence = value["sequence"].int, sequence >= 0,
              let stages = value["stages"].array else { return nil }
        self.phase = phase
        self.sequence = sequence
        self.stages = stages
        attempt = value["attemptId"].string
        endedAt = value["endedAt"].workspaceDate
        script = value["setupScript"]["name"].string
        error = value["error"].string
    }

    var running: Bool { phase == "running" }
    var failed: Bool { phase == "failed" || stages.contains { $0["status"] == "failed" } }
    var canStop: Bool {
        running && attempt?.isEmpty == false && stages.first { $0["id"] == "agent" }?["status"] == "pending"
    }

    var title: String {
        if running { return String(localized: "Setting up worktree…") }
        if phase == "cancelled" { return String(localized: "Worktree setup stopped") }
        if phase == "failed" { return String(localized: "Worktree setup failed") }
        return failed ? String(localized: "Setup script failed") : String(localized: "Worktree ready")
    }

    static func stageTitle(_ stage: JSON) -> String {
        switch stage["id"] {
        case "fetch": String(localized: "Fetch base branch")
        case "checkout": String(localized: "Checking out files")
        case "submodules": String(localized: "Submodules")
        case "setup-script": String(localized: "Run setup script")
        case "agent": String(localized: "Start agent")
        default: String(localized: "Worktree setup")
        }
    }

    var progress: String? {
        guard running, let stage = stages.first(where: { $0["status"] == "running" }) else { return nil }
        let label = Self.stageTitle(stage)
        guard let percent = stage["percent"].int, (0...100).contains(percent) else { return label }
        return label + " · " + (Double(percent) / 100).formatted(.percent)
    }

    // A background script can outlive the first turn. Keep its failure until the next user message.
    func visible(in detail: ThreadDetail) -> Bool {
        if running { return true }
        if phase == "done", !failed, detail.rewindRuns.values.contains(where: { $0["startedAt"] != .null }) { return false }
        var sent: [String: Date] = [:]
        for item in detail.items where item.kind == .user && item.sender == nil {
            sent[item.raw["messageId"].string ?? item.id] = item.createdAt
        }
        for run in detail.queuedRuns {
            if let id = run["userMessageId"].string, sent[id] == nil { sent[id] = run["requestedAt"].workspaceDate }
        }
        guard sent.count > 1, let latest = sent.values.max() else { return true }
        return endedAt.map { $0 > latest } == true
    }
}

final class WorktreeSetupButton: UIButton {
    private struct Scope: Equatable {
        let thread: String
        let subscription: RPCSubscription
    }

    private struct Stop: Equatable {
        let scope: Scope
        let stream: RPCSubscription
        let attempt: String
    }

    private weak var chat: ChatController?
    private weak var page: SettingsList?
    private var scope: Scope?
    private var reader: Task<Void, Never>?
    private var stream: RPCSubscription?
    private var setup: WorktreeSetup?
    private var preparingRun: String?
    private var stopping: Stop?
    var onShow: (() -> Void)?

    init(chat: ChatController) {
        self.chat = chat
        super.init(frame: .zero)
        isHidden = true
        accessibilityIdentifier = "worktree.setup"
        accessibilityHint = String(localized: "Details")
        addAction(UIAction { [weak self] _ in self?.showDetails() }, for: .touchUpInside)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { reader?.cancel() }

    private var current: Scope? {
        guard let chat, let detail = chat.detail, !chat.showingCache, detail.thread.id == chat.threadID,
              let subscription = chat.activeSubscription, chat.environment.permissions.contains("orchestration:read") else { return nil }
        return Scope(thread: detail.thread.id, subscription: subscription)
    }

    private static func preparing(_ detail: ThreadDetail) -> String? {
        guard let id = detail.thread.activeRunId, let run = detail.rewindRuns[id],
              run["status"] == "preparing", run["workspacePreparation"]["type"] == "worktree" else { return nil }
        return id
    }

    private static func checkOnOpen(_ detail: ThreadDetail) -> Bool {
        // An asynchronous setup script can still be running when we first open the worktree.
        guard detail.thread.worktreePath != nil || detail.thread.status == "failed" || detail.thread.status == "interrupted" else { return false }
        let latest = detail.rewindRuns.values.lazy.filter { $0["status"] != "queued" }
            .max { ($0["ordinal"].int ?? 0) < ($1["ordinal"].int ?? 0) }
        return latest?["workspacePreparation"]["type"] == "worktree"
    }

    func update() {
        guard let current, let detail = chat?.detail else { detach(); return }
        let opening = current != scope
        if opening { detach(); scope = current }
        let preparing = Self.preparing(detail)
        let starting = preparing != nil && preparing != preparingRun
        preparingRun = preparing
        if starting || (opening && Self.checkOnOpen(detail)) {
            setup = nil
            observe(current)
        } else if stream != nil, preparing == nil, setup?.running != true {
            endStream()
        }
        display()
    }

    func detach() {
        guard scope != nil else { return }
        endStream()
        scope = nil
        preparingRun = nil
        stopping = nil
        setup = nil
        isHidden = true
        page?.dismiss(animated: false)
        page = nil
    }

    private func endStream() {
        reader?.cancel()
        reader = nil
        stream = nil
    }

    private func observe(_ target: Scope) {
        endStream()
        guard let rpc = chat?.rpc else { return }
        reader = Task { [weak self] in
            do {
                let events = try await rpc.stream("subscribeWorktreeSetup", ["threadId": .string(target.thread)]) { ($0, $1) }
                for try await (value, source) in events {
                    guard !Task.isCancelled, let self, current == target, source.socketID == target.subscription.socketID else { return }
                    let previous = setup
                    if value == .null {
                        setup = nil
                    } else {
                        guard let next = WorktreeSetup(value, thread: target.thread) else { continue }
                        if previous?.attempt == next.attempt, let previous, previous.sequence > next.sequence { continue }
                        setup = next
                    }
                    stream = source
                    // Before begin(), the host can still hold the previous attempt's result.
                    if setup?.running != true, preparingRun == nil || previous?.running == true { endStream() }
                    display()
                    if reader == nil { return }
                }
            } catch {}
            guard !Task.isCancelled, let self, scope == target else { return }
            endStream()
            setup = nil
            display()
        }
    }

    private var stopTarget: Stop? {
        guard let chat, let workspace = chat.workspace, workspace.chat === chat, chat.isChatVisible,
              chat.canCompose, workspace.canOperate, workspace.catalogReady, workspace.catalog?.supportsWorktreeSetupCancel == true,
              !chat.composer.isRewinding, let scope, scope == current, workspace.changingWorkspace != scope.thread,
              let detail = chat.detail, let id = Self.preparing(detail), id == preparingRun,
              let stream, let setup, setup.canStop, let attempt = setup.attempt else { return nil }
        return Stop(scope: scope, stream: stream, attempt: attempt)
    }

    // Keep a late setup cancellation from turning into a stop of the agent that just started.
    func requestStopIfPreparing() -> Bool {
        guard let chat, let detail = chat.detail, Self.preparing(detail) != nil else { return false }
        if let target = stopTarget {
            confirm(target, from: chat)
        } else if stopping == nil {
            let supported = chat.workspace?.catalog?.supportsWorktreeSetupCancel == true
            chat.reportFailure(RPCError(supported ? String(localized: "Setup changed. Check its progress before stopping it.")
                                                   : String(localized: "Update the host to stop worktree setup.")))
        }
        return true
    }

    private func confirm(_ target: Stop, from presenter: UIViewController) {
        guard stopping == nil, target == stopTarget, let chat, let thread = chat.thread else { return }
        let message = [chat.machineName, thread.title].map(visibleApprovalText).joined(separator: " · ")
        let alert = UIAlertController(title: String(localized: "Stop worktree setup?"), message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Stop"), style: .destructive) { [weak self, weak presenter] _ in
            presenter?.performAction { [weak self] in
                guard let self, let chat = self.chat, stopping == nil else { return }
                let changed = RPCError(String(localized: "Setup changed. Check its progress before stopping it."))
                guard target == stopTarget else { throw changed }
                stopping = target
                display()
                defer { if stopping == target { stopping = nil; display() } }
                let input: JSON = ["threadId": .string(target.scope.thread), "expectedAttemptId": .string(target.attempt)]
                let result = try await chat.rpc.call("worktreeSetup.cancel", input, whileActive: target.stream)
                if result["cancelled"] != true, current == target.scope { throw changed }
            }
        })
        presenter.present(alert, animated: true)
    }

    private func display() {
        guard let setup, let detail = chat?.detail else {
            isHidden = true
            page?.dismiss(animated: true)
            return
        }
        let title = stopping?.attempt == setup.attempt && stopping != nil ? String(localized: "Stopping…") : setup.title
        let progress = setup.progress
        if configuration?.title != title || configuration?.subtitle != progress {
            var style = UIButton.Configuration.plain()
            style.title = title
            style.subtitle = progress
            style.image = UIImage(systemName: setup.failed ? "exclamationmark.triangle" : "chevron.right")
            style.imagePlacement = .trailing
            style.imagePadding = 8
            style.titleLineBreakMode = .byWordWrapping
            style.subtitleLineBreakMode = .byWordWrapping
            style.baseForegroundColor = setup.failed ? .systemOrange : .label
            configuration = style
        }
        let show = setup.visible(in: detail)
        if isHidden == show {
            isHidden = !show
            if show { onShow?() }
        }
        if let page { updateDetails(page, setup) }
    }

    private func showDetails() {
        guard let chat, let setup, scope == current, chat.workspace?.chat === chat, chat.isChatVisible else { return }
        let page = SettingsList(style: .insetGrouped)
        page.title = String(localized: "Worktree setup")
        page.navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak page] _ in
            page?.dismiss(animated: true)
        })
        self.page = page
        updateDetails(page, setup)
        let navigation = UINavigationController(rootViewController: page)
        navigation.modalPresentationStyle = .popover
        navigation.preferredContentSize = CGSize(width: 370, height: 490)
        navigation.popoverPresentationController?.sourceView = self
        navigation.popoverPresentationController?.adaptiveSheetPresentationController.detents = [.medium(), .large()]
        chat.present(navigation, animated: true)
    }

    private func updateDetails(_ page: SettingsList, _ setup: WorktreeSetup) {
        var rows: [SettingsList.Row] = []
        if let target = stopTarget {
            if stopping == target {
                rows.append(.init(String(localized: "Stopping…"), color: .secondaryLabel))
            } else {
                rows.append(.init(String(localized: "Stop setup"), symbol: "stop.circle", color: .systemRed) { [weak self, weak page] in
                    if let page { self?.confirm(target, from: page) }
                })
            }
        } else if !setup.running, let retry = chat?.setupRetryAction() {
            rows.append(.init(retry.title, symbol: "arrow.clockwise", color: .tintColor) { [weak page] in
                page?.dismiss(animated: true) { retry.performWithSender(nil, target: nil) }
            })
        } else if setup.canStop, chat?.canCompose == true, chat?.workspace?.catalog?.supportsWorktreeSetupCancel != true {
            rows.append(.init(String(localized: "Update the host to stop worktree setup."), color: .secondaryLabel))
        }
        for stage in setup.stages {
            let (status, symbol): (String, String) = switch stage["status"] {
            case "done": (String(localized: "Completed"), "checkmark.circle")
            case "skipped": (String(localized: "Skipped"), "minus.circle")
            case "failed": (String(localized: "Failed"), "xmark.circle")
            case "warning": (String(localized: "Warning"), "exclamationmark.triangle")
            case "running": (String(localized: "Running"), "clock")
            default: setup.running ? (String(localized: "Waiting"), "circle") : (String(localized: "Skipped"), "minus.circle")
            }
            let detail = [status, stage["id"] == "setup-script" ? setup.script : nil, stage["detail"].string]
                .compactMap { $0 }.map(visibleApprovalText).joined(separator: " · ")
            let warning = stage["status"] == "failed" || stage["status"] == "warning"
            let percent = stage["status"] == "running" ? stage["percent"].double : nil
            rows.append(.init(WorktreeSetup.stageTitle(stage), detail: detail, symbol: symbol, color: warning ? .systemOrange : .label,
                              accessory: percent.map { .meter($0) } ?? .none))
        }
        page.sections = [.init(setup.title, rows, footer: setup.error.map(visibleApprovalText))]
        if let lines = setup.stages.first(where: { $0["id"] == "setup-script" })?["tail"].array,
           !lines.isEmpty {
            let tail = lines.suffix(4).compactMap(\.string).map(visibleApprovalText).joined(separator: "\n")
            page.sections.append(.init(String(localized: "Output"), [.init(tail)]))
        }
    }
}
