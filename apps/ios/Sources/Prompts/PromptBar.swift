import UIKit

@MainActor final class PromptDraft {
    var answers: [String: PromptAnswer] = [:]
    var files: [String: [ComposerAttachment]] = [:]
    var feedback = ""
    var moveToComposer: (([ComposerAttachment]) throws -> Void)?
    var importing: Set<String> = []
    var afterImport: ((PromptDraft) -> Void)?

    func moveFiles(for question: String? = nil) throws {
        let selected = question.map { files[$0] ?? [] } ?? Array(files.values.joined())
        guard !selected.isEmpty else { return }
        guard let moveToComposer else { throw WorkspaceError.unavailable }
        try moveToComposer(selected)
        if let question { files[question] = nil } else { files.removeAll() }
    }

    func setImporting(_ busy: Bool, for question: String) {
        if busy { importing.insert(question) } else { importing.remove(question) }
        if importing.isEmpty, let afterImport {
            self.afterImport = nil
            afterImport(self)
        }
    }

    deinit {
        guard !files.isEmpty else { return }
        Task.detached(priority: .utility) { [files] in
            for file in files.values.joined() { file.remove() }
        }
    }
}

final class PromptBar: UIView {
    weak var host: ChatController?
    var commands: ChatCommands?
    var workspace: WorkspaceData? {
        didSet { if workspace !== oldValue { observeRelated() } }
    }
    var onRedirectChange: (() -> Void)?
    private(set) var redirectingApproval = false
    var onOpenURL: ((URL) -> Void)?
    var onOpenThread: ((_ environmentID: String, _ threadID: String) -> Void)?
    var canMove: Bool { canOperate && detail?.canStartMove == true }
    var canOperate = true {
        didSet {
            if canOperate != oldValue { closeSheet() }
        }
    }
    var upload: (([ComposerAttachment]) async throws -> [JSON])?
    var onImplementPlan: ((_ threadID: String, _ planID: String, _ text: String) async throws -> Void)?
    var writableWorkspace: (() -> String?)?

    private let button = UIButton(type: .system)
    private var detail: ThreadDetail?
    private var prompts: [ThreadPrompt] = []
    private var drafts: [ThreadPrompt.Key: PromptDraft] = [:]
    private var related: RelatedPrompts?
    private var dismissedMove: String?
    private weak var sheet: PromptSheet?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isHidden = true
        setContentHuggingPriority(.required, for: .vertical)
        setContentCompressionResistancePriority(.required, for: .vertical)
        addSubview(button)
        button.addAction(UIAction { [weak self] _ in
            guard let self, self.prompts.count == 1, let prompt = self.prompts.first else { return }
            self.present(prompt)
        }, for: .touchUpInside)
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (bar: PromptBar, _) in
            bar.invalidateIntrinsicContentSize()
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: CGSize {
        let lineHeight = UIFont.preferredFont(forTextStyle: .headline, compatibleWith: traitCollection).lineHeight
        return CGSize(width: UIView.noIntrinsicMetric, height: prompts.isEmpty ? 0 : max(44, ceil(lineHeight) + 20))
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        button.frame = bounds.insetBy(dx: 8, dy: 0)
    }

    func display(_ detail: ThreadDetail?) {
        let switched = self.detail?.thread.id != detail?.thread.id
        if self.detail?.subscription != detail?.subscription, let kind = sheet?.prompt.kind,
           [.secret, .link, .handoff, .adopt].contains(kind) {
            closeSheet()
        }
        if switched {
            drafts.removeAll()
            closeSheet()
            dismissedMove = nil
        }
        self.detail = detail
        if switched || related?.finished == true { observeRelated() }
        refresh()
    }

    private func observeRelated() {
        related = nil
        guard let workspace, let id = detail?.thread.id else { return }
        related = RelatedPrompts(workspace: workspace, threadID: id) { [weak self] in self?.refresh() }
    }

    private func refresh() {
        let current = (detail?.prompts ?? []) + (related?.prompts ?? [])
        let next = current.filter { $0.kind != .handoff || $0.id != dismissedMove }
        let changed = next != prompts
        if changed { prompts = next }
        let redirect = !pendingApprovals.isEmpty
        if redirect != redirectingApproval {
            redirectingApproval = redirect
            onRedirectChange?()
        }
        guard changed else { return }
        // A successful answer can leave the projection before the RPC returns.
        // Only an explicit cancellation or expiry means the files were unsent.
        let unsent = drafts.filter { key, _ in
            key.kind == .questions && key.thread == detail?.thread.id && detail?.unansweredRequestIDs.contains(key.id) == true
        }
        drafts = drafts.filter { key, _ in next.contains { $0.key == key } }
        if let sheet, !isCurrent(sheet.prompt) { closeSheet() }
        for draft in unsent.values { recoverFiles(draft) }
        if isHidden != next.isEmpty {
            isHidden = next.isEmpty
            host?.updateHeading()
        }
        invalidateIntrinsicContentSize()
        guard let first = next.first else {
            button.menu = nil
            return
        }
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: first.symbol)
        config.imagePadding = 10
        config.title = next.count == 1 ? first.title : String(localized: "\(next.count) requests")
        if next.count == 1, let summary = first.summary {
            config.title = "\(first.title) · \(summary)"
        }
        config.titleLineBreakMode = .byTruncatingTail
        config.baseForegroundColor = first.kind == .plan ? tintColor : .systemOrange
        button.configuration = config
        button.contentHorizontalAlignment = .leading
        button.showsMenuAsPrimaryAction = next.count > 1
        button.menu = next.count > 1 ? UIMenu(children: next.map { prompt in
            let action = UIAction(title: prompt.title, image: UIImage(systemName: prompt.symbol)) { [weak self] _ in
                self?.present(prompt)
            }
            action.subtitle = prompt.summary
            return action
        }) : nil
        if window != nil, UIAccessibility.isVoiceOverRunning {
            UIAccessibility.post(notification: .announcement, argument: config.title)
        }
    }

    private func recoverFiles(_ draft: PromptDraft) {
        guard draft.importing.isEmpty else {
            draft.afterImport = { [weak self] in self?.recoverFiles($0) }
            return
        }
        do { try draft.moveFiles() }
        catch {
            let show = { [weak self] in
                guard let self, let host, host.viewIfLoaded?.window != nil else { return }
                host.reportFailure(error) { [weak self] in self?.recoverFiles(draft) }
            }
            if let transition = host?.presentedViewController?.transitionCoordinator {
                transition.animate(alongsideTransition: nil) { _ in show() }
            } else { show() }
        }
    }

    func presentPlan(_ id: String) {
        if let prompt = detail?.planPrompt(id) { present(prompt) }
    }

    func presentRequest(_ item: TimelineItem) {
        guard let detail else { return }
        let id = item.raw["requestId"].string ?? item.id
        if let prompt = prompts.first(where: {
            $0.threadID == detail.thread.id && $0.id == id && $0.item["id"] == item.raw["id"]
        }) {
            present(prompt)
        } else if item.raw["type"] == "feedback_request", item.raw["feedbackStatus"] != "pending" {
            present(ThreadPrompt(threadID: detail.thread.id, id: id, kind: .feedback, request: .null,
                                 item: item.raw, actionable: false))
        }
    }

    func presentMove() {
        guard let detail, canMove else { return }
        present(ThreadPrompt(threadID: detail.thread.id, id: "", kind: .handoff,
                             request: .null, item: [:], actionable: true))
    }

    private func isCurrent(_ prompt: ThreadPrompt) -> Bool {
        if prompt.kind == .plan { return detail?.planPrompt(prompt.id) == prompt }
        if prompt.kind == .handoff, prompt.id.isEmpty { return canMove && prompt.threadID == detail?.thread.id }
        if prompt.kind == .feedback, !prompt.actionable { return prompt.threadID == detail?.thread.id }
        return prompts.contains(prompt)
    }

    private func closeSheet() {
        sheet?.clearPrivateInput?()
        sheet?.navigationController?.presentingViewController?.dismiss(animated: true)
        sheet = nil
    }

    // A redirect belongs to this thread. A child approval shown here must never consume its parent's message.
    private var pendingApprovals: [ThreadPrompt] {
        guard let detail, !prompts.contains(where: { $0.kind == .questions }) else { return [] }
        return prompts.filter { $0.threadID == detail.thread.id && $0.kind == .approval && $0.actionable }
    }

    func handleApprovalBeforeSend(text: String, hasAttachments: Bool) async throws -> Bool {
        let pending = pendingApprovals
        guard let detail, let first = pending.first else { return false }
        let feedback = first.request["responseCapability"]["supportsFeedback"] == true
        let declining = feedback ? [first] : pending
        guard declining.allSatisfy({ approval in
            approval.item["options"].array?.contains { $0["decision"] == "decline" } ?? true
        }) else {
            throw RPCError(String(localized: "Choose a response in the approval request before sending."))
        }
        let message = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if feedback && (hasAttachments || message.isEmpty) {
            throw RPCError(String(localized: "Send approval feedback as text without attachments."))
        }
        guard let host, host.presentedViewController == nil, canOperate, !detail.isCached, let commands else {
            throw CancellationError()
        }
        let title = feedback ? String(localized: "Decline with this feedback?")
            : String(localized: "Decline pending approvals and send this message?")
        let summary = ([host.machineName] + declining.compactMap(\.summary)).joined(separator: "\n\n")
        let alert = UIAlertController(title: title, message: summary, preferredStyle: .alert)
        let confirmed = await withCheckedContinuation { continuation in
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in continuation.resume(returning: false) })
            alert.addAction(UIAlertAction(title: String(localized: "Decline and send"), style: .default) { _ in continuation.resume(returning: true) })
            host.present(alert, animated: true)
        }
        guard confirmed else { throw RPCError(String(localized: "Message kept as a draft.")) }
        for approval in declining {
            guard canOperate, isCurrent(approval) else { throw CancellationError() }
            try await commands.respond(threadID: approval.threadID, requestID: approval.id, decision: "decline",
                                       feedback: feedback ? message : nil)
            if feedback { return true }
        }
        guard self.detail?.thread.id == detail.thread.id, !prompts.contains(where: {
            $0.threadID == detail.thread.id && $0.kind == .approval && $0.actionable && !pending.contains($0)
        }) else { throw RPCError(String(localized: "The requests changed. Review them before sending.")) }
        return false
    }

    private func canAnswer(_ prompt: ThreadPrompt) -> Bool {
        guard detail?.isCached == false else { return false }
        switch prompt.kind {
        case .link: return host?.activeSubscription != nil && host?.environment.permissions.contains("access:write") == true
        case .secret: return canOperate && host?.activeSubscription != nil
        case .handoff, .adopt: return canOperate && host?.activeSubscription != nil && commands != nil
        case .plan: return canOperate && onImplementPlan != nil
        default: return canOperate && commands != nil
        }
    }

    private func checkMove(_ prompt: ThreadPrompt, on source: WorkspaceController, subscription: RPCSubscription) throws {
        guard prompt.kind == .handoff, prompt.actionable, canMove, isCurrent(prompt),
              let host, host.workspace === source, host.threadID == prompt.threadID,
              commands?.rpc === source.rpc, host.activeSubscription == subscription, source.canOperate,
              source.catalogReady, source.catalog?.supportsHandoff == true,
              let detail else {
            throw HandoffProblem.unavailable
        }
        // While editing a queued reply, the composer and the saved outbox can hold different drafts.
        guard detail.queuedRuns.isEmpty, !host.composer.sendBusy, host.composer.pendingSend == nil,
              !host.composer.queuedForDelivery, source.offlineSends[host.draftID] == nil,
              let saved = ComposerDrafts.readIfValid(host.draftID), saved.pendingSend == nil, saved.queue.isEmpty else {
            throw HandoffProblem.pendingSend
        }
        if detail.thread.isRunning && prompt.item["type"] != "handoff_request" { throw HandoffProblem.unavailable }
    }

    private func present(_ prompt: ThreadPrompt) {
        guard let host, isCurrent(prompt), host.presentedViewController == nil else { return }
        let draft = drafts[prompt.key] ?? PromptDraft()
        if prompt.kind == .questions || prompt.kind == .approval { drafts[prompt.key] = draft }
        if prompt.kind == .questions {
            draft.moveToComposer = { [weak host, draftID = host.draftID] files in
                guard let host, host.threadID == prompt.threadID, host.draftID == draftID,
                      host.composer.parent === host, let workspace = host.workspace,
                      !workspace.requiresSignIn else { throw WorkspaceError.unavailable }
                try host.composer.importShared("", files: files, maxFileBytes: workspace.catalog?.maxFileUploadBytes)
            }
        }
        let subscription = host.activeSubscription
        let content = PromptSheet(prompt: prompt, machine: host.machineName, draft: draft, enabled: canAnswer(prompt), allowsFiles: upload != nil) {
            [weak self] response in
            guard let self else { throw CancellationError() }
            try await self.submit(response, for: prompt, draft: draft, subscription: subscription)
        }
        content.requestWorkspace = host.workspace
        content.openURL = onOpenURL
        content.openThread = onOpenThread
        content.dismissFailedMove = { [weak self] in
            self?.dismissedMove = prompt.id
            self?.refresh()
        }
        if prompt.kind == .handoff, let subscription, let source = host.workspace {
            let validate = { [weak self, weak content, weak source] in
                guard let self, let content, sheet === content, let source else { throw HandoffProblem.unavailable }
                try checkMove(prompt, on: source, subscription: subscription)
            }
            content.moveOptions = { [weak source] in
                guard let source else { throw HandoffProblem.unavailable }
                try validate()
                let result = try await source.rpc.call("threadHandoff.options", ["threadId": .string(prompt.threadID)],
                                                       whileActive: subscription)
                try validate()
                guard let options = result["options"].array else { throw EnvironmentAuthError.invalidResponse }
                return options
            }
            content.linkMachine = { [weak source] link, access in
                guard let source else { throw HandoffProblem.unavailable }
                try await link.create(on: source, access: access, subscription: subscription, validate: validate)
            }
        }
        if prompt.kind == .plan, let cwd = writableWorkspace?(), !cwd.isEmpty, let commands {
            content.savePlan = { [weak self] path, markdown in
                guard let self, self.writableWorkspace?() == cwd, self.isCurrent(prompt) else { throw CancellationError() }
                try await commands.savePlan(markdown, in: cwd, path: path)
            }
        }
        let navigation = UINavigationController(rootViewController: content)
        navigation.modalPresentationStyle = .pageSheet
        if let presentation = navigation.sheetPresentationController {
            presentation.detents = [.medium(), .large()]
            presentation.selectedDetentIdentifier = .large
            presentation.prefersGrabberVisible = true
        }
        if let workspace = host.workspace {
            workspace.placeSheet(navigation, leading: workspace.hasInspector)
        }
        sheet = content
        host.present(navigation, animated: true)
    }

    private func submit(
        _ response: ThreadPrompt.Response, for prompt: ThreadPrompt, draft: PromptDraft, subscription: RPCSubscription?
    ) async throws {
        guard canAnswer(prompt), prompt.actionable, isCurrent(prompt),
              let commands else { throw CancellationError() }
        let thread = prompt.threadID
        let id = prompt.id
        switch response {
        case .link(let answer):
            guard let subscription, let workspace = host?.workspace, workspace.rpc === commands.rpc else { throw RPCSubscription.changed }
            try await answer.submit(for: prompt, on: workspace, subscription: subscription) {
                self.host?.workspace === workspace && self.host?.activeSubscription == subscription && self.isCurrent(prompt)
            }
        case .secret(let answer):
            guard prompt.kind == .secret, let subscription, host?.activeSubscription == subscription,
                  let workspace = host?.workspace, workspace.rpc === commands.rpc else { throw RPCSubscription.changed }
            let payload = try answer.payload(for: prompt, sources: workspace.secretSources)
            _ = try await commands.rpc.call("secrets.answerRequest", payload, whileActive: subscription)
        case .approve(let decision, let feedback):
            try await commands.respond(threadID: thread, requestID: id, decision: decision, feedback: feedback)
        case .answer(let answers):
            var attachments: [String: JSON] = [:]
            for (question, files) in draft.files where !files.isEmpty {
                guard let upload, canOperate, isCurrent(prompt) else { throw CancellationError() }
                attachments[question] = .array(try await upload(files))
            }
            guard canOperate, isCurrent(prompt) else { throw CancellationError() }
            try await commands.answer(threadID: thread, requestID: id, answers: answers,
                                      attachmentsByQuestionID: attachments)
        case .dismiss:
            try await commands.dismiss(threadID: thread, requestID: id)
        case .implement(let text):
            guard let onImplementPlan else { throw CancellationError() }
            try await onImplementPlan(thread, id, text)
        case .feedback(let send, let include):
            _ = try await commands.rpc.call("agentFeedback.answerRequest", [
                "threadId": .string(thread), "turnItemId": .string(id),
                "answer": send ? "send" : "decline", "includeConversation": .bool(send && include),
            ])
        case .move(let environment, let project):
            guard let subscription, let source = host?.workspace, source.environment.id != environment else {
                throw HandoffProblem.unavailable
            }
            try checkMove(prompt, on: source, subscription: subscription)
            var fields = prompt.moveFields
            fields["environmentId"] = .string(environment)
            fields["projectId"] = .string(project)
            _ = try await commands.rpc.call("threadHandoff.start", fields, whileActive: subscription)
        case .cancelMove:
            guard prompt.kind == .handoff, let subscription, host?.activeSubscription == subscription,
                  host?.workspace?.rpc === commands.rpc else { throw RPCSubscription.changed }
            _ = try await commands.rpc.call("threadHandoff.cancel", prompt.cancelMoveFields, whileActive: subscription)
        case .adopt:
            guard prompt.kind == .adopt, let subscription, host?.activeSubscription == subscription,
                  let source = host?.workspace, source.rpc === commands.rpc, source.canOperate else {
                throw RPCSubscription.changed
            }
            _ = try await commands.rpc.call("threadHandoff.adopt", ["threadId": .string(thread)], whileActive: subscription)
        case .recovery(let update):
            _ = try await commands.rpc.call("orchestration.dispatchCommand", [
                "type": "thread.metadata.update", "threadId": .string(thread),
                "commandId": .string(UUID().uuidString), "limitRecovery": update,
            ])
        }
    }
}

private extension ChatCommands {
    func savePlan(_ markdown: String, in cwd: String, path: String) async throws {
        _ = try await rpc.call("projects.writeFile", [
            "cwd": .string(cwd), "relativePath": .string(path),
            "create": ["contents": .string(markdown.hasSuffix("\n") ? markdown : markdown + "\n")],
        ])
    }
}
