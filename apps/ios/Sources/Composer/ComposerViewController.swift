import UIKit

// Attaching every hidden notice and attachment strip makes UIKit lay them all
// out during each push. Insert a row on first use and let the stack hide it later.
final class ComposerStack: UIStackView {
    private let rows: [UIView]

    init(rows: [UIView], content: [UIView]) {
        self.rows = rows
        super.init(frame: .zero)
        axis = .vertical
        content.forEach(addArrangedSubview)
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError() }

    func includeVisibleRows() {
        var index = 0
        for row in rows {
            if row.superview == nil {
                guard !row.isHidden else { continue }
                insertArrangedSubview(row, at: index)
            }
            index += 1
        }
    }
}

final class ComposerViewController: UIViewController, UITextViewDelegate, NSTextStorageDelegate {
    var onSubmit: ((DraftSubmission) async throws -> Void)?
    var onSideChat: ((ComposerSubmission) async throws -> Void)?
    var onOpenAttachment: ((JSON, [JSON]) -> Void)?
    var draftPreview: ComposerPreview?
    var onUsage: (() -> Void)?
    var destination: String? { didSet { if oldValue != destination, isViewLoaded { renderControls() } } }
    var shortViewport = false {
        didSet { if shortViewport != oldValue { viewIfLoaded?.setNeedsLayout() } }
    }
    var isRewinding = false {
        didSet {
            guard isViewLoaded else { return }
            rewindNotice.isHidden = !isRewinding
            add.isEnabled = !isRewinding
            updateSend()
        }
    }
    var threadID: String? { didSet { if oldValue != threadID { suggest(force: true) } } }
    var onInterrupt: ((String) async throws -> Void)?
    var cwd: String? { didSet { if oldValue != cwd { suggest(force: true) } } }
    var selection: ChatSelection? {
        guard let choice = rawSelection else { return nil }
        return choice.options.isEmpty ? choice : model?.resolvingPromptOptions(choice) ?? choice
    }
    private var rawSelection: ChatSelection? {
        if let choice = draft.choice { return choice }
        guard let choice = current else { return nil }
        if threadID == nil, draft.modelHint?.matches(choice) == false { return nil }
        return choice
    }
    var selectedWorkspace: JSON? {
        get { draft.workspace }
        set {
            draft.workspace = newValue
            save()
            persist()
            if isViewLoaded { updateSend() }
        }
    }
    var reviewOrigin: ReviewItem? {
        get { draft.reviewOrigin }
        set {
            draft.reviewOrigin = newValue
            save()
            persist()
        }
    }
    var pendingSend: PendingSend? { draft.pendingSend }
    var queuedForDelivery: Bool { !draft.queue.isEmpty }
    var editingQueuedRunID: String? { draft.edit?.runID }

    private var target: (id: String, rpc: RPCClient)?
    private(set) var draftUnavailable = false
    // An import can span a new thread's first send, which changes its storage key.
    private var draftIdentity = UUID()
    private var draft = ComposerDraft()
    private var current: ChatSelection?
    private var runningModel: TurnModel?
    private var lastDefault: DraftModel?
    private var catalog: ProviderCatalog?
    private var catalogReady = false
    private var lockedProviderID: String?
    private var catalogProblem: String?
    private weak var modelPicker: ModelPickerController?
    private var confirmedDuringDiscovery = false
    private var provider: ChatProvider? {
        guard let id = rawSelection?.instanceId else { return nil }
        return catalog?.providers.first { $0.id == id }
    }
    private var model: ChatModel? {
        guard let id = rawSelection?.model else { return nil }
        return provider?.models.first { $0.id == id }
    }
    private var running = false
    private var enabled = false
    private(set) var preferences = ChatInputPreferences.current
    private var redirectingApproval = false
    private var supportsSteer = false
    private var sendSymbol: String?
    private var lastUpload: (files: [ComposerAttachment], values: [JSON], date: Date)?
    private var sending: Set<String> = []
    private var promoted: [String: String] = [:]
    private var queuedRuns: [JSON]?
    private var queuedItems: [JSON] = []
    private var savingEdit = false
    private var stopping = false
    private var pendingPastes: Set<String> = []
    private var importing: Bool { picker.isBusy || !pendingPastes.isEmpty }
    private var search: Task<Void, Never>?
    private var activeTrigger: ComposerTrigger?
    private let workspaceCommands = WorkspaceCommands()
    private let offlineButton = UIButton(type: .system)
    private let freshNotice = UIButton(type: .system)
    private let editNotice = UIButton(type: .system)
    private let savedDraft = UIButton(type: .system)
    private let existingFiles = ComposerStrip()
    private let rewindNotice = UILabel()
    private let picker = AttachmentPicker()
    private let editor = ComposerEditor()
    private var restoringText = false
    private var refreshReferenceColor = false
    private weak var reviewNotes: ComposerStrip?
    private let input = UIView()
    private var inlineLayout: [NSLayoutConstraint] = []
    private var expandedLayout: [NSLayoutConstraint] = []
    private var expanded = false
    private let files = ComposerStrip()
    private let suggestions = ComposerStrip()
    private let notice = UILabel()
    private let add = UIButton(type: .system)
    private let models = UIButton(type: .system)
    private let modelChevron = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10, weight: .semibold))
    private lazy var sendWidth = send.widthAnchor.constraint(equalToConstant: 44)
    private lazy var largeModelWidth = models.widthAnchor.constraint(equalTo: input.widthAnchor)
    private let stop = UIButton(type: .system)
    private let send = UIButton(type: .system)
    private lazy var actions = UIStackView(arrangedSubviews: [models, stop, send])
    private lazy var surface = ComposerStack(rows: [existingFiles, files], content: [input])
    private lazy var column = ComposerStack(rows: [notice, rewindNotice, freshNotice, editNotice, savedDraft, offlineButton],
                                            content: [suggestions, surface])

    static func failedToSave(_ keys: Dictionary<String, ComposerDraft>.Keys) {
        for composer in live.allObjects {
            guard let key = composer.draftKey, keys.contains(key) else { continue }
            composer.error(String(localized: "Couldn’t save"))
        }
    }

    @discardableResult
    static func removeDrafts(environmentID: String) -> Bool {
        for composer in live.allObjects where composer.target?.id.hasPrefix(environmentID + "/") == true {
            composer.editor.undoManager?.removeAllActions(withTarget: composer.editor)
            composer.target = nil
            composer.draftIdentity = UUID()
        }
        ComposerModelKey.forget(in: environmentID)
        return ComposerDrafts.remove(environmentID: environmentID)
    }

    private static let live = NSHashTable<ComposerViewController>.weakObjects()
    static var openDraftIDs: Set<String> { Set(live.allObjects.compactMap { $0.target?.id }) }

    func configure(draftID: String, rpc: RPCClient) {
        Self.live.add(self)
        let changed = target?.id != draftID
        guard changed else { target = (draftID, rpc); return }
        draftIdentity = UUID()
        loadViewIfNeeded()
        current = nil
        runningModel = nil
        catalog = nil
        catalogReady = false
        lockedProviderID = nil
        confirmedDuringDiscovery = false
        running = false
        redirectingApproval = false
        supportsSteer = false
        enabled = false
        stopping = false
        lastUpload = nil
        workspaceCommands.invalidate()
        queuedRuns = nil
        queuedItems = []
        do {
            let edit = try ComposerDrafts.read(draftID + "/edit")
            draft = edit.edit == nil ? try ComposerDrafts.read(draftID) : edit
            target = (draftID, rpc)
            draftUnavailable = false
        } catch {
            target = nil
            draft = ComposerDraft()
            draftUnavailable = true
        }
        lastDefault = draft.modelHint
        displayDraftText()
        editor.selectedRange = NSRange(location: draft.text.utf16.count, length: 0)
        editor.undoManager?.removeAllActions(withTarget: editor)
        error(draft.pendingSend == nil || queuedForDelivery ? nil : String(localized: "Send was not confirmed. Tap Send to check and retry."))
        renderFiles()
        renderControls()
        suggest(force: true)
    }

    // A launch can complete after the user left the draft or opened its new thread.
    private static func promote(_ source: ComposerDraft, from key: String, to destination: String) -> Bool {
        guard key != destination, var value = ComposerDrafts.readIfValid(destination) else { return false }
        value.mergeAfterLaunch(source)
        guard ComposerDrafts.commit([destination: value, key: .init()]) else { return false }
        for composer in live.allObjects {
            if composer.draftKey == key {
                composer.target?.id = destination
                if composer.sending.contains(key) {
                    composer.promoted[key] = destination
                    composer.sending.insert(destination)
                }
            }
            if composer.draftKey == destination { composer.applyDelivery(value) }
        }
        return true
    }

    enum DeliveryState: Equatable {
        case review(OfflineSend.PauseReason?)
        case sending, checking, sent, unconfirmed, retry
        case rejected(OfflineSend.PauseReason?)
    }

    // Keep the message and its ID together on disk until the host confirms receipt.
    private static var delivering = Set<String>()
    private var deliveringMessage: Bool {
        draft.pendingSend.map { Self.delivering.contains($0.messageID) } ?? false
    }

    @discardableResult
    static func transition(_ reply: OfflineSend, to state: DeliveryState, created: ThreadSummary? = nil) -> Bool {
        let key = reply.key
        let attempt = reply.attempt
        switch state {
        case .sent, .unconfirmed, .retry, .rejected:
            guard delivering.remove(attempt.messageID) != nil else { return false }
        case .review, .sending, .checking: break
        }
        guard var value = ComposerDrafts.readIfValid(key), value.queue.first == reply else { return false }
        switch state {
        case .review(let reason):
            guard value.waitingToSend else { return false }
            value.queue[0].paused = true
            value.queue[0].pauseReason = reason
        case .sending:
            guard value.waitingToSend, delivering.insert(attempt.messageID).inserted else { return false }
            value.pendingSend = attempt
        case .checking:
            guard value.pendingSend == attempt, delivering.insert(attempt.messageID).inserted else { return false }
        case .retry, .rejected:
            guard value.pendingSend == attempt else { return false }
            value.pendingSend = nil
            value.queue[0].paused = true
            // Only a definitive refusal consumes the ID. A lost response must reuse it.
            if case .rejected(let reason) = state {
                value.queue[0].attempt.messageID = UUID().uuidString
                value.queue[0].pauseReason = reason
            }
        case .unconfirmed, .sent:
            guard value.pendingSend == attempt else { return false }
            if state == .sent {
                guard (reply.launchDraft == nil && created == nil) ||
                    (reply.launchDraft != nil && created?.id == attempt.threadID && created?.projectId == reply.projectID &&
                     value.workspace == attempt.workspace && value.reviewOrigin == nil) else { return false }
                value.pendingSend = nil
                value.queue.removeFirst()
                if let created {
                    var previous = reply.selection
                    value.queue = value.queue.map { next in
                        defer { previous = next.selection }
                        return next.asReply(to: created, after: previous)
                    }
                } else if reply.selection != reply.previous, value.queue.first?.selection == reply.selection {
                    value.queue[0].followsAcceptedSelection = true
                }
                if !value.hasContent && value.queue.isEmpty {
                    value.modelHint = nil
                    value.choiceSubmitted = value.choice == reply.selection ? true : nil
                }
            }
        }
        if state == .sent, let created {
            // Never persist replies under the old project key. A relaunch would strand them there.
            guard promote(value, from: key, to: reply.environmentID + "/thread/" + created.id) else { return false }
        } else {
            guard ComposerDrafts.commit([key: value]) else {
                delivering.remove(attempt.messageID)
                return false
            }
            for composer in live.allObjects where composer.draftKey == key {
                composer.applyDelivery(value)
            }
        }
        if state == .sent { ComposerDrafts.removeUnused(attempt.message.attachments) }
        return true
    }

    private func applyDelivery(_ value: ComposerDraft) {
        draft = value
        if editor.text != draft.text {
            let caret = editor.selectedRange
            displayDraftText()
            editor.selectedRange = NSRange(location: min(draft.text.utf16.count, caret.location), length: 0)
        }
        renderFiles()
        if canFollowThread { save() }
        renderControls()
    }

    private func offlineWorkspace(in chat: ChatController) -> JSON? {
        guard chat.reviewOrigin == nil, draft.reviewOrigin == nil, draft.freshContext != true,
              chat.project.allowsDraft(offline: true, scratchRoot: chat.workspace?.sidebar.scratchWorkspaceRoot) else { return nil }
        if let target = draft.workspace {
            switch target["type"].string {
            case "root": return target
            case "existing_worktree" where target["worktreePath"].string != nil: return target
            case "worktree" where target["baseRef"].string != nil: return target
            default: return nil
            }
        }
        // Never guess a worktree base or use a different default after reconnect.
        guard let catalog, !catalog.prefersWorktree(for: chat.project) else { return nil }
        return ["type": "root"]
    }

    private var offline: Bool {
        guard let chat = parent as? ChatController, chat.workspace?.connected == false else { return false }
        return chat.workspace?.requiresSignIn == false && chat.canCompose && draft.edit == nil
    }

    private var offlineProblem: String? {
        guard let chat = parent as? ChatController else { return nil }
        if redirectingApproval || chat.thread?.needsAttention == true || chat.detail?.pendingRequests.isEmpty == false {
            return String(localized: "Respond to the request before queuing a reply.")
        }
        if draft.text.utf16.count > ComposerDraft.maxInputLength {
            return String(localized: "Messages can contain up to 120,000 characters.")
        }
        if draft.text.drop(while: { $0.isWhitespace }).starts(with: "/") {
            return String(localized: "Reconnect to run a command.")
        }
        if selection == nil || (chat.thread != nil && current == nil) {
            return String(localized: "Reconnect to check the model before sending.")
        }
        if let thread = chat.thread, let selection,
           selection.runtimeMode != thread.runtimeMode || selection.interactionMode != thread.interactionMode {
            return String(localized: "Reconnect to change permissions or Plan mode.")
        }
        if chat.thread == nil && offlineWorkspace(in: chat) == nil {
            return String(localized: "Reconnect to check the workspace before sending.")
        }
        return nil
    }

    private func queueOffline() {
        guard let key = draftKey, let chat = parent as? ChatController, let selection,
              offline, !sendBusy, draft.hasContent, draft.pendingSend == nil, draft.queue.first?.paused != true,
              chat.thread?.archivedAt == nil, offlineProblem == nil, ComposerDrafts.readIfValid(key) == draft else { return }
        guard validateReferences(in: draft.message.wire) else { return }
        let launch = chat.thread == nil
        if launch { draft.workspace = offlineWorkspace(in: chat) }
        let id = chat.threadID ?? draft.queue.first?.attempt.threadID ?? UUID().uuidString
        let attempt = PendingSend(threadID: id, workspace: launch ? draft.workspace : nil, message: draft.message)
        let send = OfflineSend(environmentID: chat.environment.id, attempt: attempt, projectID: chat.project.id,
                               directory: launch ? chat.project.workspaceRoot : chat.cwd, branch: chat.thread?.branch,
                               selection: selection, previous: launch ? nil : current,
                               launchDraft: launch ? key : nil, cachedModelFingerprint: chat.detail?.offlineModel?.fingerprint)
        let previous = draft
        draft.queue.append(send)
        if launch { draft.choice = selection }
        draft.acknowledge(attempt.message)
        guard ComposerDrafts.commit([key: draft]) else { draft = previous; return }
        error(nil)
        showDraft(focusEditor: false)
        if launch { chat.updateWorkspaceTitle() }
        editor.undoManager?.removeAllActions(withTarget: editor)
        UIImpactFeedbackGenerator(style: .light, view: self.send).impactOccurred()
        UIAccessibility.post(notification: .announcement, argument: String(localized: "Queued for delivery"))
    }

    private func restoreOffline(_ send: OfflineSend) {
        let first = draft.queue.first == send
        var restored = draft
        guard let key = draftKey, !sendBusy, editor.markedTextRange == nil,
              restored.restoreOffline(send) else { return }
        guard ComposerDrafts.readIfValid(key) == draft else {
            error(String(localized: "The chat changed. Select the message again."))
            return
        }
        // A restart can deliver the old row until this transaction succeeds.
        guard ComposerDrafts.commit([key: restored]) else {
            error(String(localized: "Couldn’t cancel. The message is still queued."))
            return
        }
        draft = restored
        let workspace = (parent as? ChatController)?.workspace
        if first { workspace?.offlineSends.removeValue(forKey: key)?.cancel() }
        showSwitchedDraft()
        if threadID == nil { (parent as? ChatController)?.updateWorkspaceTitle() }
        workspace?.deliverOfflineSends()
    }

    private func deliveryMenu() -> [UIMenuElement] {
        guard let first = draft.queue.first else { return [] }
        if draft.pendingSend != nil {
            let check = UIAction(title: String(localized: "Check send"), image: UIImage(systemName: "arrow.clockwise"),
                                 attributes: enabled && !deliveringMessage ? [] : .disabled) { [weak self] _ in
                guard let self, let chat = parent as? ChatController, let workspace = chat.workspace else { return }
                Task {
                    do { try await workspace.checkOfflineSend(first, detail: chat.detail) }
                    catch { self.error(error.localizedDescription) }
                }
            }
            check.subtitle = first.preview
            return [check]
        }
        var items: [UIMenuElement] = []
        if first.paused, !needsHostUpdate(first) {
            let paused = first.launchDraft == nil && (parent as? ChatController)?.detail?.offlineRepliesPaused == true
            let retry = UIAction(title: String(localized: "Try again"), image: UIImage(systemName: "arrow.clockwise"),
                                 attributes: enabled && !paused ? [] : .disabled) { [weak self] _ in
                guard let self, let key = draftKey, draft.queue.first == first, ComposerDrafts.readIfValid(key) == draft else { return }
                var resumed = draft
                resumed.queue[0].paused = false
                resumed.queue[0].pauseReason = nil
                guard ComposerDrafts.commit([key: resumed]) else { return }
                draft = resumed
                error(nil)
                renderControls()
                (parent as? ChatController)?.workspace?.deliverOfflineSends()
            }
            if paused {
                retry.subtitle = String(localized: "Move to draft or retry after work resumes.")
            } else if let branch = first.expectedBranch {
                retry.subtitle = String(localized: "Requires branch \(branch)")
            }
            items.append(retry)
        }
        for (index, item) in draft.queue.enumerated() {
            let title: String
            if draft.queue.count > 1 { title = String(localized: "Move message \(index + 1) to draft") }
            else { title = first.paused ? String(localized: "Return to draft") : String(localized: "Cancel send") }
            let action = UIAction(title: title, image: UIImage(systemName: "arrow.uturn.backward"),
                                  attributes: sendBusy ? .disabled : []) { [weak self] _ in self?.restoreOffline(item) }
            action.subtitle = item.preview
            items.append(action)
        }
        return items
    }

    private func needsHostUpdate(_ send: OfflineSend) -> Bool {
        guard catalogReady, let catalog else { return false }
        return send.requiresHostUpdate(catalog)
    }

    private func updateOfflineButton(problem: String?) {
        let title: String
        let symbol: String
        let warning: Bool
        if let first = draft.queue.first {
            warning = first.paused || (draft.pendingSend != nil && !deliveringMessage)
            if deliveringMessage { title = String(localized: "Sending…") }
            else if draft.pendingSend != nil { title = String(localized: "Send unconfirmed · Check send") }
            else if first.paused && needsHostUpdate(first) { title = String(localized: "Update the host to send queued messages.") }
            else if first.paused {
                switch first.pauseReason {
                case .checkout: title = String(localized: "Not sent · Checkout changed")
                case .thread: title = String(localized: "Not sent · Review thread")
                case .queuePaused: title = String(localized: "Not sent · Queue paused")
                case nil: title = String(localized: "Not sent · Review message")
                }
            }
            else if catalogReady, catalog?.providers.first(where: { $0.id == first.selection.instanceId })?.checkingModels == true {
                title = String(localized: "Checking model…")
            }
            else if draft.queue.count > 1 { title = String(localized: "\(draft.queue.count) messages queued") }
            else { title = String(localized: "Queued · \(first.preview)") }
            symbol = warning ? "exclamationmark.triangle" : "clock"
        } else if let problem {
            warning = true
            title = problem
            symbol = "info.circle"
        } else {
            offlineButton.isHidden = true
            return
        }
        if offlineButton.configuration?.title != title {
            var config = UIButton.Configuration.plain()
            config.title = title
            config.titleLineBreakMode = draft.queue.isEmpty ? .byWordWrapping : .byTruncatingTail
            config.image = UIImage(systemName: symbol)
            config.imagePadding = 6
            config.baseForegroundColor = warning ? .warningInk : .tintColor
            offlineButton.configuration = config
        }
        offlineButton.accessibilityValue = destination
        offlineButton.isUserInteractionEnabled = !draft.queue.isEmpty && !deliveringMessage
        offlineButton.accessibilityTraits = offlineButton.isUserInteractionEnabled ? .button : .staticText
        offlineButton.isHidden = false
    }

    private var canLaunch: Bool {
        guard enabled, catalogReady, let selection, let provider, provider.allowsLaunch(selection) else { return false }
        return !provider.checkingModels || confirmedDuringDiscovery
    }

    func validateLaunch(_ submitted: ChatSelection) throws {
        guard canLaunch, selection == submitted else {
            throw ComposerProblem("The model or its settings changed. Check the model before sending.")
        }
    }

    private func selectionProblem(_ choice: ChatSelection, modelOnly: Bool = false) -> String? {
        if let lockedProviderID, lockedProviderID != choice.instanceId {
            return String(localized: "This conversation cannot switch providers. Choose a model from the current provider.")
        }
        guard catalogReady, let catalog else { return nil }
        return modelOnly ? catalog.modelDenial(choice) : catalog.selectionDenial(choice)
    }

    func validateSelection(_ choice: ChatSelection, modelOnly: Bool = false) throws {
        if let reason = selectionProblem(choice, modelOnly: modelOnly) { throw RPCError(reason) }
    }

    private var draftProblem: String? {
        guard let choice = selection, draft.pendingSend == nil else { return nil }
        if let edit = draft.edit {
            guard choice.modelSelection != edit.originalSelection?.modelSelection else { return nil }
            return selectionProblem(choice, modelOnly: true)
        }
        return selectionProblem(choice)
    }

    func beginSend(_ message: DraftMessage, threadID: String?, workspace: JSON?,
                   selection: ChatSelection? = nil) throws -> PendingSend {
        guard let target else { throw WorkspaceError.unavailable }
        guard !deliveringMessage, draft.queue.isEmpty, try ComposerDrafts.read(target.id) == draft else { throw CancellationError() }
        let choiceSubmitted: Bool? = selection != nil && draft.choice == selection ? true : nil
        let pending: PendingSend
        if let previous = draft.pendingSend, previous.message == message, previous.workspace == workspace,
           threadID == nil || threadID == previous.threadID {
            if draft.choiceSubmitted == choiceSubmitted { return previous }
            pending = previous
        } else {
            pending = PendingSend(threadID: threadID ?? UUID().uuidString, workspace: workspace, message: message)
        }
        let previousFiles = draft.pendingSend?.message.attachments ?? []
        // The server can commit before the normal draft debounce fires.
        var sending = draft
        sending.workspace = workspace
        sending.choiceSubmitted = choiceSubmitted
        sending.pendingSend = pending
        guard ComposerDrafts.commit([target.id: sending]) else { throw ComposerProblem("Couldn’t save") }
        draft = sending
        ComposerDrafts.removeUnused(previousFiles)
        return pending
    }

    // A definitive refusal is replayed by command ID. Keep the current draft
    // and use a new ID on retry. An unknown delivery must keep its old ID.
    func rejectedSend(_ pending: PendingSend) {
        guard let target, draft.pendingSend == pending,
              ComposerDrafts.readIfValid(target.id) == draft else { return }
        var rejected = draft
        rejected.pendingSend = nil
        rejected.choiceSubmitted = nil
        guard ComposerDrafts.commit([target.id: rejected]) else { return }
        draft = rejected
        ComposerDrafts.removeUnused(pending.message.attachments)
    }

    func checkSendBeforeMove(_ pending: PendingSend, on subscription: RPCSubscription) async throws -> Bool {
        guard let chat = parent as? ChatController, !sendBusy, draft.pendingSend == pending,
              draft.queue.isEmpty, activeSubscription == subscription else { throw RPCSubscription.changed }
        let accepted = try await pending.wasAccepted(detail: chat.detail) { [rpc = chat.rpc] in
            try await rpc.call($0, $1, whileActive: subscription)
        }
        guard activeSubscription == subscription, !sendBusy, draft.pendingSend == pending,
              draft.queue.isEmpty, chat.workspaceMissing else { throw RPCSubscription.changed }
        if accepted { try acknowledge(pending.message) }
        // Keep the original ID on a miss. The next explicit Send can safely retry it.
        error(accepted ? nil : String(localized: "Not sent · Review message"))
        return accepted
    }

    func acknowledge(_ submitted: DraftMessage, clearPending: Bool = true, movingTo destination: String? = nil) throws {
        guard let target else { throw CancellationError() }
        var latest = try ComposerDrafts.read(target.id)
        guard latest.pendingSend?.messageID == draft.pendingSend?.messageID else { throw CancellationError() }
        latest.acknowledge(submitted)
        if clearPending { latest.pendingSend = nil }
        // Until the follow-up is safe in the new thread, keep the delivery ID
        // in the old draft so reopening can check the original send.
        if let destination {
            guard Self.promote(latest, from: target.id, to: destination) else {
                throw ComposerProblem("Message sent. Couldn’t save the draft.")
            }
        } else {
            guard ComposerDrafts.commit([target.id: latest]) else {
                throw ComposerProblem("Message sent. Couldn’t save the draft.")
            }
            draft = latest
            if canFollowThread || draft.modelHint != modelHint { save() }
        }
        if !submitted.attachments.isEmpty || submitted.references != nil {
            editor.undoManager?.removeAllActions(withTarget: editor)
        }
        ComposerDrafts.removeUnused(submitted.attachments)
        if editor.text != draft.text {
            let caret = editor.selectedRange
            displayDraftText()
            let offset = max(0, caret.location - submitted.text.utf16.count)
            editor.selectedRange = NSRange(location: min(offset, draft.text.utf16.count), length: 0)
        }
        renderFiles()
    }

    func upload(_ files: [ComposerAttachment]) async throws -> [JSON] {
        guard let target else { throw WorkspaceError.unavailable }
        if let lastUpload, lastUpload.files == files, Date().timeIntervalSince(lastUpload.date) < 86_400 {
            return lastUpload.values
        }
        let uploads = try await ComposerAttachment.upload(files, rpc: target.rpc)
        lastUpload = (files, uploads, Date())
        return uploads
    }

    private func receiveAttachments(at position: NSRange? = nil) -> AttachmentPicker.Batch {
        let insertion = ComposerDraft.AttachmentInsertion(text: draft.text, selection: position ?? editor.selectedRange)
        return { [weak self, draftIdentity] results in
            let incoming = results.compactMap { try? $0.get() }
            var retained = Set<UUID>()
            defer { for file in incoming where !retained.contains(file.id) { file.remove() } }
            guard let self, self.draftIdentity == draftIdentity else { return }
            for case .failure(let problem) in results { self.error(problem.localizedDescription) }
            guard !incoming.isEmpty else { return }
            var existing, files: [ComposerAttachment]
            repeat {
                existing = draft.attachments
                files = await ComposerAttachment.unique(incoming, alongside: existing)
                guard self.draftIdentity == draftIdentity else { return }
            } while existing != draft.attachments
            guard !files.isEmpty else { return }
            do {
                guard let key = draftKey, !isRewinding, !savingEdit, editor.isEditable, editor.markedTextRange == nil,
                      ComposerDrafts.readIfValid(key) == draft else { throw ComposerProblem("Open a writable draft first.") }
                var next = draft
                let caret = try next.attach(files, at: insertion, selection: editor.selectedRange)
                retained = Set(files.map(\.id))
                applyReferenceEdit(next, selection: caret)
            } catch { self.error(error.localizedDescription) }
        }
    }

    func archiveInsertion(replacing archive: ComposerAttachment? = nil) -> ((ComposerAttachment) throws -> ChatController)? {
        guard let chat = parent as? ChatController, chat.canCompose, chat.thread?.archivedAt == nil,
              catalog?.maxFileUploadBytes != nil, let key = draftKey else { return nil }
        return { [weak self, weak chat, draftIdentity] file in
            guard let self, let chat, parent === chat, chat.canCompose, chat.thread?.archivedAt == nil,
                  let workspace = chat.workspace, workspace.chat === chat, !workspace.requiresSignIn,
                  workspace.sessions == nil || workspace.sessions?.active?.visibleWorkspace === workspace,
                  target?.id == chat.draftID, self.draftIdentity == draftIdentity, draftKey == key,
                  !sendBusy, draft.pendingSend == nil, editor.isEditable, editor.markedTextRange == nil,
                  ComposerDrafts.readIfValid(key) == draft else { throw ComposerProblem("Open a writable draft first.") }
            guard file.isImage || file.sizeBytes <= (catalog?.maxFileUploadBytes ?? 0) else {
                throw ComposerProblem("This machine cannot accept one of the files. Deselect it or choose another machine.")
            }
            var next = draft
            let selection: NSRange
            if let archive {
                selection = try next.replaceAttachment(archive, with: file, selection: editor.selectedRange)
            } else {
                let caret = NSRange(location: NSMaxRange(editor.selectedRange), length: 0)
                selection = try next.attach([file], at: .init(text: draft.text, selection: caret), selection: caret)
            }
            applyReferenceEdit(next, selection: selection)
            return chat
        }
    }

    private func importsChanged() {
        recoverFinishedEdit()
        updateSend()
    }

    private func pasteText(_ text: String) -> Bool {
        guard target != nil, !isRewinding, !savingEdit else { return false }
        let selection = editor.selectedRange
        do {
            guard let name = try draft.pastedFileName(text, replacing: selection, maxBytes: catalog?.maxFileUploadBytes,
                                                     pending: pendingPastes) else { return false }
            pendingPastes.insert(name)
            updateSend()
            let receive = receiveAttachments(at: selection)
            Task {
                defer { pendingPastes.remove(name); importsChanged() }
                let result = await Task.detached(priority: .userInitiated) {
                    Result { try ComposerAttachment.paste(text, name: name) }
                }.value
                await receive([result])
            }
        } catch { self.error(error.localizedDescription) }
        return true
    }

    func update(catalog: ProviderCatalog?, selection: ChatSelection?, isRunning: Bool, canSend: Bool,
                catalogReady: Bool = true, lockedProviderID: String? = nil, supportsSteer: Bool? = nil,
                redirectingApproval: Bool = false, runningModel: TurnModel? = nil) {
        let selection = selection.flatMap { choice in
            threadID == nil && catalog?.matchesConfiguredModel(choice) == false ? nil : choice
        }
        let steer = supportsSteer == true
        let problem = catalogReady ? nil : (parent as? ChatController)?.workspace?.catalogProblem
        guard self.catalog != catalog || self.catalogReady != catalogReady || catalogProblem != problem || current != selection ||
                running != isRunning || enabled != canSend || self.supportsSteer != steer || self.lockedProviderID != lockedProviderID ||
                self.redirectingApproval != redirectingApproval || self.runningModel != runningModel else {
            if isViewLoaded { updateSend() }
            return
        }
        self.runningModel = runningModel
        self.redirectingApproval = redirectingApproval
        self.supportsSteer = steer
        if !catalogReady || self.catalog?.synchronizedSocketID != catalog?.synchronizedSocketID {
            confirmedDuringDiscovery = false
        }
        if threadID == nil, draft.choice == nil, provider?.checkingModels != true, let resolvedModel {
            lastDefault = resolvedModel
        }
        self.catalog = catalog
        self.catalogReady = catalogReady
        self.lockedProviderID = lockedProviderID
        catalogProblem = problem
        current = selection
        running = isRunning
        enabled = canSend
        if provider?.checkingModels != true { confirmedDuringDiscovery = false }
        if let draftKey, canFollowThread || draft.modelHint != modelHint, ComposerDrafts.readIfValid(draftKey) == draft {
            save()
        }
        modelPicker?.lockedProviderID = lockedProviderID
        modelPicker?.update(catalog: catalogReady ? catalog : nil, selection: displayedModel, problem: problem)
        if isViewLoaded {
            renderControls()
            suggest(force: true)
        }
    }

    var hasFocus: Bool { editor.isFirstResponder }
    func focus() { if !draftUnavailable { editor.becomeFirstResponder() } }

    func insertQuote(_ text: String) {
        guard !isRewinding, !savingEdit, !text.isEmpty else { return }
        focus()
        do { insert(try draft.quoteInsertion(text, replacing: editor.selectedRange)) }
        catch { self.error(error.localizedDescription) }
    }

    func insertCitation(_ source: String) {
        guard !isRewinding, !savingEdit, editor.markedTextRange == nil, let citation = AssistantCitation(source) else { return }
        focus()
        let range = draft.referenceEditRange(editor.selectedRange) ?? editor.selectedRange
        let record: JSON = ["kind": "assistant-citation", "source": .string(source), "label": .string(citation.label)]
        do { try insertReference(record, replacing: range) }
        catch { self.error(error.localizedDescription) }
    }

    func insert(_ text: String) {
        guard !draftUnavailable, !savingEdit else { return }
        focus()
        let range = editor.selectedRange
        if editor.isFirstResponder {
            editor.insertText(text)
        } else {
            let updated = (editor.text as NSString).replacingCharacters(in: range, with: text)
            draft.adjustReferences(replacing: range, delta: text.utf16.count - range.length)
            draft.text = updated
            displayDraftText()
            editor.selectedRange = NSRange(location: range.location + text.utf16.count, length: 0)
            textViewDidChange(editor)
        }
        if draft.text != editor.text { textViewDidChange(editor) }
    }

    func insertTerminalContext(_ record: JSON) throws {
        guard threadID != nil, record["kind"] == "terminal" else { throw ComposerProblem("Open a writable draft first.") }
        try insertContext(record, origin: nil)
    }

    func reviewInsertion(_ record: JSON, checkout origin: DiffReview.Origin?) -> (String) throws -> Void {
        { [weak self, draftIdentity, draftKey] note in
            guard let self, draftIdentity == self.draftIdentity, self.draftKey == draftKey else {
                throw ComposerProblem("The draft changed. Open the review comment again.")
            }
            try insertContext(ComposerReference.commenting(record, with: note), origin: origin)
        }
    }

    var reviewReferences: [ComposerReference]? {
        guard let refs = draft.references, refs.contains(where: { $0.reviewContext != nil }),
              !sendBusy, draft.pendingSend == nil, draft.edit == nil else { return nil }
        return refs
    }

    func relocateReviews(_ updates: [Int: JSON], matching refs: [ComposerReference]) {
        guard let key = draftKey, reviewReferences == refs, presentedViewController == nil,
              editor.isEditable, editor.markedTextRange == nil, ComposerDrafts.readIfValid(key) == draft,
              let selection = draft.replaceReferences(updates, selection: editor.selectedRange) else { return }
        displayDraftText()
        editor.selectedRange = selection
        textViewDidChange(editor)
        persist()
    }

    private func insertContext(_ record: JSON, origin: DiffReview.Origin?) throws {
        guard let key = draftKey, !sendBusy, draft.pendingSend == nil, draft.edit == nil,
              editor.isEditable, editor.markedTextRange == nil, ComposerDrafts.readIfValid(key) == draft else {
            throw ComposerProblem("Open a writable draft first.")
        }
        // Attaching context from another pane must not replace a selection in the composer.
        let caret = NSRange(location: NSMaxRange(editor.selectedRange), length: 0)
        try insertReference(record, replacing: caret, origin: origin)
    }

    private func insertReference(_ record: JSON, replacing range: NSRange, origin: DiffReview.Origin? = nil) throws {
        guard let span = Range(range, in: draft.text), let label = ComposerReference.label(record) else {
            throw ComposerProblem("Open a writable draft first.")
        }
        let before = draft.text[..<span.lowerBound].last?.isWhitespace == false ? " " : ""
        let after = draft.text[span.upperBound...].first?.isWhitespace == true ? "" : " "
        let position = NSRange(location: range.location + before.utf16.count, length: label.utf16.count)
        var next = draft
        next.replaceReferenceText(range, with: before + label + after)
        let ref = ComposerReference(range: position, record: record, reviewCheckout: origin?.checkout, reviewContext: origin?.context)
        next.references = ((next.references ?? []) + [ref]).sorted { $0.range.location < $1.range.location }
        let wire = next.message.wire
        if record["kind"] == "assistant-citation" {
            let blocks = ComposerTrigger.fences(next.text[...], excluding: next.references?.map(\.range) ?? []).closed
            guard let start = Range(position, in: next.text)?.lowerBound, !blocks.contains(where: { $0.contains(start) }) else {
                throw ComposerProblem("Place the cursor outside a reference or code block.")
            }
            guard wire.text.utf16.count <= ComposerDraft.maxInputLength else {
                throw ComposerProblem("This quote would make the message too long. Shorten the draft or select less text.")
            }
        } else {
            guard let records = wire.context?["records"].array, records.contains(record),
                  (draft.references?.count ?? 0) + 1 == next.references?.count else {
                throw ComposerProblem("Place the cursor outside a reference or code block.")
            }
            guard records.count <= 200 else { throw ComposerProblem("Remove some references before sending.") }
            guard wire.text.utf16.count <= ComposerDraft.maxInputLength else {
                throw ComposerProblem("Messages can contain up to 120,000 characters.")
            }
        }
        applyReferenceEdit(next, selection: NSRange(location: NSMaxRange(position) + after.utf16.count, length: 0))
    }

    func prefill(_ text: String, selection: ChatSelection? = nil) throws {
        guard target != nil, !isRewinding else { throw ComposerProblem("Open a writable draft first.") }
        try validateRestore([])
        try draft.prefill(text, selection: selection)
        showDraft()
    }

    func appendContext(_ text: String, attachments: [ComposerAttachment] = []) throws {
        guard target != nil, !isRewinding else { throw ComposerProblem("Open a writable draft first.") }
        guard !savingEdit, !importing, sending.isEmpty else {
            throw ComposerProblem("Wait for the current message or file import to finish.")
        }
        try draft.append(text, files: attachments)
        showDraft()
    }

    func importShared(_ text: String, files: [ComposerAttachment], maxFileBytes: Int?) throws {
        guard !isRewinding, let target else { throw WorkspaceError.unavailable }
        try validateRestore(files)
        guard try ComposerDrafts.read(target.id) == draft else { throw WorkspaceError.unavailable }
        guard draft.pendingSend == nil && draft.queue.isEmpty else {
            throw ComposerProblem("Check the previous send before changing this draft.")
        }
        guard files.allSatisfy({ $0.isImage || $0.sizeBytes <= (maxFileBytes ?? 0) }) else {
            throw ComposerProblem("This machine cannot accept one of the files. Deselect it or choose another machine.")
        }
        var merged = draft
        try merged.append(text, files: files)
        guard merged.text.utf16.count <= ComposerDraft.maxInputLength else {
            throw ComposerProblem("Messages can contain up to 120,000 characters.")
        }
        guard ComposerDrafts.commit([target.id: merged]) else { throw ComposerProblem("Couldn’t save") }
        draft = merged
        showDraft(focusEditor: false)
    }

    private func showDraft(focusEditor: Bool = true) {
        save()
        displayDraftText()
        editor.selectedRange = NSRange(location: draft.text.utf16.count, length: 0)
        renderFiles()
        renderControls()
        if focusEditor { focus() }
        suggest(force: true)
    }

    // A remote queue edit can switch drafts while a picker or its options menu is open.
    private func showSwitchedDraft(focusEditor: Bool = true) {
        draftIdentity = UUID()
        modelPicker?.navigationController?.dismiss(animated: true)
        editor.undoManager?.removeAllActions(withTarget: editor)
        error(nil)
        showDraft(focusEditor: focusEditor)
    }

    func validateRestore(_ attachments: [ComposerAttachment]) throws {
        guard !draftUnavailable else { throw ComposerProblem("Couldn’t load the draft.") }
        guard draft.edit == nil else { throw ComposerProblem("Finish editing the queued message first.") }
        guard !importing, sending.isEmpty else { throw ComposerProblem("Wait for the current message or file import to finish.") }
        try ComposerAttachment.validate(draft.attachments + attachments)
    }

    func restoreMessage(_ restored: DraftMessage) {
        draft.attachments = restored.attachments + draft.attachments
        draft.appendText(restored.text, references: restored.references, first: true)
        displayDraftText()
        editor.selectedRange = NSRange(location: restored.text.utf16.count, length: 0)
        textViewDidChange(editor)
        renderFiles()
        focus()
    }

    func retry(_ failure: TimelineItem, prompt: TimelineItem, on subscription: RPCSubscription) async {
        guard let chat = parent as? ChatController, let id = threadID, let key = draftKey, !sendBusy else { return }
        let identity = draftIdentity
        let before = draft
        func current() -> Bool {
            chat.workspace?.chat === chat && chat.isChatVisible && chat.canCompose && chat.threadID == id &&
                activeSubscription == subscription && draftIdentity == identity && draftKey == key &&
                chat.detail?.retryPrompt(for: failure) === prompt
        }
        guard current() else { return }
        guard draft.edit == nil else { error(String(localized: "Finish editing the queued message first.")); return }
        guard draft.pendingSend == nil else { error(String(localized: "Check the previous send before changing this draft.")); return }
        guard editor.markedTextRange == nil, ComposerDrafts.readIfValid(key) == before else {
            error(String(localized: "The chat changed. Select the message again."))
            return
        }
        sending.insert(key)
        updateSend()
        defer { sending.remove(key); updateSend() }
        if !prompt.attachments.isEmpty || prompt.raw["textOmitted"] == true {
            showNotice(String(localized: "Loading…"), color: .secondaryLabel)
        }
        var files: [ComposerAttachment] = []
        do {
            let recovered = try await ThreadRewind.loadPrompt(prompt, in: id, data: chat.data, rpc: chat.rpc)
            files = recovered.attachments
            let latest = await chat.data.liveThread(id, on: subscription)
            try Task.checkCancellation()
            guard current(), latest?.retryPrompt(for: failure) === prompt, !isRewinding, !importing,
                  editor.markedTextRange == nil, draft == before, ComposerDrafts.readIfValid(key) == before else {
                throw ComposerProblem("The chat changed. Select the message again.")
            }
            try draft.restoreForRetry(recovered)
            showSwitchedDraft()
            persist()
        } catch {
            files.forEach { $0.remove() }
            if draftIdentity == identity, draftKey == key { self.error(error.localizedDescription) }
        }
    }

    func setInteractionMode(_ mode: String) {
        choose { $0.interactionMode = mode }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        editor.textStorage.delegate = self
        view.backgroundColor = .appBackground
        editor.delegate = self
        let referenceTap = ReferenceTap(target: self, action: #selector(tapReference(_:)))
        referenceTap.delegate = self
        editor.addGestureRecognizer(referenceTap)
        editor.completions = suggestions
        editor.submit = { [weak self] alternate in
            guard let self else { return }
            submit(alternate ? followUp?.alternate : nil, fromKeyboard: true)
        }
        editor.dismissCompletions = { [weak self] in
            self?.search?.cancel()
            self?.suggestions.show([])
        }
        editor.pasteImages = { [weak self] providers, range in
            guard let self, !isRewinding else { return }
            picker.importImages(providers, receive: receiveAttachments(at: range))
        }
        editor.pasteText = { [weak self] text in self?.pasteText(text) ?? false }
        picker.onBusy = { [weak self] _ in self?.importsChanged() }
        notice.numberOfLines = 3
        notice.font = .preferredFont(forTextStyle: .footnote)
        notice.adjustsFontForContentSizeCategory = true
        notice.isHidden = true
        notice.isUserInteractionEnabled = true
        notice.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(clearError)))

        add.setImage(UIImage(systemName: "plus", withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .medium)), for: .normal)
        add.accessibilityLabel = String(localized: "Attach")
        add.showsMenuAsPrimaryAction = true
        models.accessibilityIdentifier = "composer.model"
        models.showsLargeContentViewer = true
        models.addInteraction(UILargeContentViewerInteraction())
        models.addAction(UIAction { [weak self] _ in self?.showModels() }, for: .touchUpInside)
        stop.accessibilityLabel = String(localized: "Stop turn")
        stop.configuration = actionButton("stop.fill", foreground: .white, background: .systemRed)
        stop.addAction(UIAction { [weak self] _ in self?.interrupt() }, for: .touchUpInside)
        send.accessibilityIdentifier = "composer.send"
        send.addAction(UIAction { [weak self] _ in self?.submit() }, for: .touchUpInside)

        configureInput()
        surface.backgroundColor = .appPanel
        surface.layer.borderColor = UIColor.label.withAlphaComponent(0.15).resolvedColor(with: traitCollection).cgColor
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.surface.layer.borderColor = UIColor.label.withAlphaComponent(0.15).resolvedColor(with: self.traitCollection).cgColor
        }
        surface.layer.borderWidth = 1
        surface.layer.cornerRadius = 26
        surface.clipsToBounds = true
        freshNotice.setTitle(String(localized: "Next message starts a fresh session"), for: .normal)
        freshNotice.setImage(UIImage(systemName: "xmark.circle"), for: .normal)
        freshNotice.accessibilityHint = String(localized: "Cancel the fresh session")
        freshNotice.addAction(UIAction { [weak self] _ in self?.setFresh(false) }, for: .touchUpInside)
        rewindNotice.text = String(localized: "Rewinding…")
        rewindNotice.textAlignment = .center
        rewindNotice.font = .preferredFont(forTextStyle: .footnote)
        rewindNotice.adjustsFontForContentSizeCategory = true
        rewindNotice.isHidden = !isRewinding
        add.isEnabled = !isRewinding
        editNotice.setTitle(String(localized: "Editing queued message"), for: .normal)
        editNotice.setImage(UIImage(systemName: "xmark.circle"), for: .normal)
        editNotice.accessibilityHint = String(localized: "Cancel editing")
        editNotice.addAction(UIAction { [weak self] _ in self?.cancelEdit() }, for: .touchUpInside)
        savedDraft.accessibilityIdentifier = "composer.savedDraft"
        savedDraft.preferredMenuElementOrder = .fixed
        savedDraft.addAction(UIAction { [weak self] _ in
            guard let self, !savedDraft.showsMenuAsPrimaryAction, let key = draftKey,
                  let item = draft.savedMessages?.first, item.fromQueue else { return }
            reviewEdit(item, key: key)
        }, for: .touchUpInside)
        savedDraft.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.savedDraftMenu() ?? [])
        }])
        offlineButton.accessibilityIdentifier = "composer.offline"
        offlineButton.showsMenuAsPrimaryAction = true
        offlineButton.preferredMenuElementOrder = .fixed
        offlineButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.deliveryMenu() ?? [])
        }])
        for button in [savedDraft, offlineButton] {
            let height = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
            height.priority = .defaultHigh
            height.isActive = true
        }
        column.spacing = 4
        column.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(column)
        let bottom = column.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -6)
        bottom.priority = .init(999)
        NSLayoutConstraint.activate([
            column.topAnchor.constraint(equalTo: view.topAnchor, constant: 4),
            bottom,
            column.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 12),
            column.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -12),
        ])
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.editor.invalidateIntrinsicContentSize()
            self.sendSymbol = nil
            self.renderControls()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(persist), name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(preferencesChanged), name: ChatInputPreferences.didChange, object: nil)
        preferencesChanged()
    }

    @objc private func preferencesChanged() {
        preferences = .current
        editor.returnKey = preferences.returnKey
        renderControls()
        UIMenuSystem.main.setNeedsRebuild()
    }

    private func configureInput() {
        actions.alignment = .center
        for control in [add, models, stop, send] {
            control.tintColor = .label
            control.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            let width: NSLayoutConstraint
            if control === models { width = control.widthAnchor.constraint(greaterThanOrEqualToConstant: 44) }
            else if control === send { width = sendWidth }
            else { width = control.widthAnchor.constraint(equalToConstant: 44) }
            width.priority = .init(999)
            width.isActive = true
        }
        models.setContentHuggingPriority(.defaultHigh, for: .horizontal)
        models.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        largeModelWidth.priority = .init(998)
        models.clipsToBounds = true
        for child in [add, editor, actions] {
            child.translatesAutoresizingMaskIntoConstraints = false
            input.addSubview(child)
        }
        // Keep the same text view attached when the draft opens above the controls.
        let typingRoom = editor.widthAnchor.constraint(greaterThanOrEqualTo: input.widthAnchor, multiplier: 0.25)
        typingRoom.priority = .defaultHigh
        inlineLayout = [
            editor.leadingAnchor.constraint(equalTo: add.trailingAnchor),
            editor.trailingAnchor.constraint(equalTo: actions.leadingAnchor),
            editor.bottomAnchor.constraint(equalTo: input.bottomAnchor, constant: -4),
            actions.topAnchor.constraint(greaterThanOrEqualTo: input.topAnchor, constant: 4),
            typingRoom,
        ]
        expandedLayout = [
            editor.leadingAnchor.constraint(equalTo: input.leadingAnchor, constant: 12),
            editor.trailingAnchor.constraint(equalTo: input.trailingAnchor, constant: -12),
            editor.bottomAnchor.constraint(equalTo: actions.topAnchor),
        ]
        NSLayoutConstraint.activate(inlineLayout + [
            add.leadingAnchor.constraint(equalTo: input.leadingAnchor, constant: 4),
            add.centerYAnchor.constraint(equalTo: actions.centerYAnchor),
            editor.topAnchor.constraint(equalTo: input.topAnchor, constant: 4),
            actions.leadingAnchor.constraint(greaterThanOrEqualTo: add.trailingAnchor),
            actions.trailingAnchor.constraint(equalTo: input.trailingAnchor, constant: -4),
            actions.bottomAnchor.constraint(equalTo: input.bottomAnchor, constant: -4),
        ])
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let height = view.window?.bounds.height ?? .infinity
        editor.maximumHeight = min(shortViewport ? 88 : 164, height * 0.19)
        updateInputLayout()
    }

    private func updateInputLayout() {
        let height = view.window?.bounds.height ?? .infinity
        let width = view.bounds.width - 24
        let large = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
        let controls = 52 + (send.isHidden ? 44 : sendWidth.constant)
        let room = width - controls - ceil(models.intrinsicContentSize.width)
        let needsRoom: Bool
        if editor.textStorage.length == 0 {
            let minimum = ceil(max(width * 0.25, editor.placeholder.intrinsicContentSize.width + 8))
            needsRoom = width > 0 && minimum > room
        } else if editor.textStorage.length <= 128, let font = editor.font {
            let text = editor.textStorage.string
            let textWidth = (text as NSString).size(withAttributes: [.font: font]).width
            needsRoom = text.contains(where: \.isNewline) || max(textWidth + 16, width * 0.25) > room
        } else {
            needsRoom = true
        }
        let open = height >= 520 && (needsRoom || !files.isHidden || !existingFiles.isHidden || large)
        if open && large { largeModelWidth.constant = -controls }
        largeModelWidth.isActive = open && large
        guard open != expanded else { return }
        expanded = open
        NSLayoutConstraint.deactivate(open ? inlineLayout : expandedLayout)
        NSLayoutConstraint.activate(open ? expandedLayout : inlineLayout)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        persist()
    }

    @objc private func persist() { ComposerDrafts.persist() }

    private var resolvedModel: DraftModel? {
        guard let provider, let model else { return nil }
        return DraftModel(instanceId: provider.id, model: model.id, name: model.name, providerName: provider.name)
    }

    private var canFollowThread: Bool {
        threadID != nil && enabled && draft.choiceSubmitted == true && draft.choice == current &&
            draft.pendingSend == nil && draft.queue.isEmpty && draft.text.isEmpty && draft.attachments.isEmpty
    }

    // An untouched draft has no stored hint. If typing starts during discovery, remember
    // the displayed destination so a different default still needs confirmation.
    private var pendingHint: DraftModel? {
        guard threadID == nil, draft.choice == nil, let pending = catalog?.checkingDefault,
              let prior = draft.modelHint ?? lastDefault, prior.instanceId == pending.instanceId,
              pending.model == nil || pending.model == prior.model else { return nil }
        return prior
    }

    private var modelHint: DraftModel? {
        guard draft.choice != nil || !draft.text.isEmpty || !draft.attachments.isEmpty || draft.pendingSend != nil else { return nil }
        if let choice = selection, draft.modelHint?.matches(choice) == false { return resolvedModel }
        if provider?.checkingModels == true { return draft.modelHint ?? resolvedModel }
        if let resolvedModel { return resolvedModel }
        // A cached thread can omit its selection. Keep its last label offline
        // without using that label to select a model or enable Send.
        if threadID != nil, enabled, catalogReady { return nil }
        return draft.modelHint ?? pendingHint
    }

    private var draftKey: String? {
        target.map { $0.id + (draft.edit == nil ? "" : "/edit") }
    }

    private func save() {
        if canFollowThread {
            draft.choice = nil
            draft.choiceSubmitted = nil
        } else if draft.pendingSend == nil && (!draft.text.isEmpty || !draft.attachments.isEmpty) {
            draft.choiceSubmitted = nil
        }
        let hadHint = draft.modelHint != nil
        draft.modelHint = modelHint
        if let draftKey { ComposerDrafts.save(draft, for: draftKey) }
        if hadHint && draft.modelHint == nil { renderControls() }
    }

    @objc private func clearError() { error(nil) }

    private func error(_ message: String?) { showNotice(message, color: .deletionInk) }

    private func showNotice(_ message: String?, color: UIColor) {
        notice.textColor = color
        notice.text = message
        notice.isHidden = message == nil
        if let message {
            column.includeVisibleRows()
            UIAccessibility.post(notification: .announcement, argument: message)
        }
    }

    private func displayDraftText() {
        restoringText = true
        defer { restoringText = false }
        editor.textColor = .appText
        editor.text = draft.text
        colorReferences()
        refreshPromptEffort()
    }

    private func colorReferences() {
        let storage = editor.textStorage
        if refreshReferenceColor || draft.references != nil {
            storage.beginEditing()
            storage.addAttribute(.foregroundColor, value: UIColor.appText, range: NSRange(location: 0, length: storage.length))
            for ref in draft.references ?? [] where NSMaxRange(ref.range) <= storage.length {
                storage.addAttribute(.foregroundColor, value: UIColor.systemBlue, range: ref.range)
            }
            storage.endEditing()
            editor.typingAttributes[.foregroundColor] = UIColor.appText
        }
        refreshReferenceColor = false
        showReviewNotes()
    }

    private func showReviewNotes() {
        let buttons = draft.references?.enumerated().compactMap { index, ref -> UIButton? in
            guard let note = ref.reviewNotePreview, let id = ref.record["contextId"].string else { return nil }
            var config = UIButton.Configuration.plain()
            config.title = note
            config.titleLineBreakMode = .byTruncatingTail
            config.image = UIImage(systemName: "text.bubble")
            config.imagePadding = 8
            config.baseForegroundColor = .label
            let button = UIButton(configuration: config)
            button.accessibilityIdentifier = "composer.reviewPreview"
            button.accessibilityLabel = ref.record["label"].string
            button.accessibilityValue = note
            button.accessibilityHint = String(localized: "Edit comment")
            button.addAction(UIAction { [weak self] _ in
                // Typing before the label changes its range without rebuilding the strip.
                guard let self, let refs = draft.references, refs.indices.contains(index),
                      refs[index].record["contextId"].string == id else { return }
                openReference(refs[index])
            }, for: .touchUpInside)
            return button
        } ?? []
        guard !buttons.isEmpty else { reviewNotes?.removeFromSuperview(); return }
        let strip = reviewNotes ?? ComposerStrip()
        if strip.superview == nil {
            surface.insertArrangedSubview(strip, at: surface.arrangedSubviews.count - 1)
            reviewNotes = strip
        }
        strip.show(buttons)
        for button in buttons {
            button.widthAnchor.constraint(lessThanOrEqualTo: strip.frameLayoutGuide.widthAnchor, constant: -12).isActive = true
        }
    }

    private func bind(_ references: [ComposerReference], at offset: Int) {
        var all = draft.references ?? []
        for var ref in references {
            ref.range.location += offset
            guard let range = Range(ref.range, in: draft.text),
                  String(draft.text[range]) == ComposerReference.label(ref.record) else { continue }
            all.append(ref)
        }
        draft.references = all.isEmpty ? nil : all.sorted { $0.range.location < $1.range.location }
        colorReferences()
        save()
        suggest(force: true)
    }

    private func applyReferenceEdit(_ next: ComposerDraft, selection: NSRange) {
        let old = draft.message
        let queued = draft.edit?.files
        let previous = editor.selectedRange
        let removed = DraftUndoFiles(old.attachments.filter { !next.attachments.contains($0) })
        let undo = editor.undoManager
        undo?.registerUndo(withTarget: editor) { [weak self, draftIdentity, removed, expected = next.message,
                                                  files = next.edit?.files] _ in
            defer { withExtendedLifetime(removed) {} }
            guard let self, self.draftIdentity == draftIdentity, !savingEdit, !isRewinding,
                  editor.isEditable, editor.markedTextRange == nil, draft.message == expected,
                  draft.edit?.files == files, let key = draftKey, ComposerDrafts.readIfValid(key) == draft else { return }
            var restored = draft
            restored.text = old.text
            restored.references = old.references
            restored.attachments = old.attachments
            if let queued { restored.edit?.files = queued }
            applyReferenceEdit(restored, selection: previous)
        }
        draft = next
        if editor.text != draft.text || old.references != draft.references {
            undo?.disableUndoRegistration()
            restoringText = true
            editor.text = draft.text
            refreshReferenceColor = true
            colorReferences()
            editor.selectedRange = selection
            restoringText = false
            undo?.enableUndoRegistration()
            if editor.isFirstResponder { editor.scrollRangeToVisible(selection) }
        }
        if old.attachments != next.attachments || queued != next.edit?.files { renderFiles() }
        textViewDidChange(editor)
        persist()
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
        guard !restoringText, editor.markedTextRange == nil, let replacement = draft.referenceEditRange(range),
              Range(replacement, in: draft.text) != nil else { return true }
        var next = draft
        next.replaceReferenceText(replacement, with: text)
        applyReferenceEdit(next, selection: NSRange(location: replacement.location + text.utf16.count, length: 0))
        return false
    }

    func textStorage(_ textStorage: NSTextStorage, didProcessEditing editedMask: NSTextStorage.EditActions,
                     range editedRange: NSRange, changeInLength delta: Int) {
        guard !restoringText, editedMask.contains(.editedCharacters), let before = draft.references?.count else { return }
        let old = NSRange(location: editedRange.location, length: editedRange.length - delta)
        draft.adjustReferences(replacing: old, delta: delta)
        if draft.references?.count != before { refreshReferenceColor = true }
    }

    func textViewDidChange(_ textView: UITextView) {
        draft.text = editor.text
        refreshPromptEffort()
        if refreshReferenceColor, editor.markedTextRange == nil { colorReferences() }
        save()
        updateSend()
        suggest()
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        if textView.selectedRange.length == 0, textView.typingAttributes[.foregroundColor] as? UIColor == .systemBlue {
            textView.typingAttributes[.foregroundColor] = UIColor.appText
        }
        suggest()
    }

    func textViewDidEndEditing(_ textView: UITextView) {
        activeTrigger = nil
        search?.cancel()
        suggestions.show([])
    }

    func textViewDidBeginEditing(_ textView: UITextView) { suggest() }

    private func renderFiles() {
        existingFiles.show((draft.edit?.files ?? []).map { file in
            let name = file["name"].string ?? String(localized: "Attachment")
            return ComposerStrip.attachment(name, open: { [weak self] in
                guard let self, let siblings = draft.edit?.files else { return }
                onOpenAttachment?(file, siblings)
            }) { [weak self] in
                guard let self, !savingEdit, editor.markedTextRange == nil, let edit = draft.edit, edit.files.contains(file) else { return }
                var next = draft
                var caret = editor.selectedRange
                if let id = file["id"].string, draft.references?.contains(where: { $0.record["attachmentId"].string == id }) == true {
                    caret = next.removeReferences(to: id, selection: caret)
                } else {
                    let wire = draft.message.wire
                    let revised = edit.removingReferences(to: file, from: wire.text)
                    if revised != wire.text {
                        let updated = ComposerReference.decode(revised, context: wire.context ?? .null)
                        next.text = updated.text
                        next.references = updated.references
                        caret = NSRange(location: min(caret.location, next.text.utf16.count), length: 0)
                    }
                }
                next.edit?.files.removeAll { $0["id"] == file["id"] }
                applyReferenceEdit(next, selection: caret)
            }
        })
        files.show(draft.attachments, open: { [weak self] in self?.preview($0) }) { [weak self] file in
            guard let self, let id = target?.id, !sending.contains(id), !savingEdit,
                  editor.markedTextRange == nil, draft.attachments.contains(file) else { return }
            var next = draft
            next.attachments.removeAll { $0.id == file.id }
            let caret = next.removeReferences(to: file.id.uuidString, selection: editor.selectedRange)
            applyReferenceEdit(next, selection: caret)
        }
        surface.includeVisibleRows()
    }

    private func preview(_ file: ComposerAttachment) {
        let attachments = draft.attachments
        guard attachments.contains(file), presentedViewController == nil else { return }
        Task { [draftIdentity] in
            do {
                let preview = try await Task.detached(priority: .userInitiated) {
                    try ComposerPreview(file: file, attachments: attachments)
                }.value
                guard self.draftIdentity == draftIdentity, draft.attachments.contains(file),
                      presentedViewController == nil, view.window != nil else { return }
                presentPreview(preview, source: file)
            } catch {
                if self.draftIdentity == draftIdentity, draft.attachments.contains(file) { self.error(error.localizedDescription) }
            }
        }
    }

    private func choose(startingWith initial: ChatSelection? = nil, _ change: (inout ChatSelection) -> Void) {
        guard var value = initial ?? selection else { return }
        change(&value)
        draft.choice = value
        draft.choiceSubmitted = nil
        save()
        renderControls()
        suggest(force: true)
    }

    private var environmentID: String { target?.id.components(separatedBy: "/").first ?? "" }

    private var displayedModel: ModelPickerController.Display {
        if let choice = selection {
            let checking = threadID == nil && catalogReady && provider?.checkingModels == true && !confirmedDuringDiscovery
            let cached = (parent as? ChatController)?.detail?.offlineModel
            let savedName = cached?.choice == choice ? cached?.displayName : nil
            let name = modelHint?.name ?? model?.name ?? savedName ?? choice.model
            return .init(key: ComposerModelKey(choice.instanceId, choice.model),
                         name: name == "default" ? String(localized: "Default") : name, checking: checking)
        }
        if let prior = pendingHint {
            return .init(key: ComposerModelKey(prior.instanceId, prior.model), name: prior.name, checking: catalogReady)
        }
        let checking = threadID == nil && catalogReady && draft.modelHint == nil && catalog?.checkingDefault != nil
        return .init(name: modelHint?.name, checking: checking)
    }

    @objc private func showModels() {
        guard let target, !savingEdit, threadID == nil || enabled, presentedViewController == nil else { return }
        let list = ModelPickerController(catalog: catalogReady ? catalog : nil, selection: displayedModel, problem: catalogProblem,
                                         environment: environmentID, rpc: target.rpc)
        modelPicker = list
        list.lockedProviderID = lockedProviderID
        list.onSelect = { [weak self, draftIdentity] provider, model in
            guard let self, self.draftIdentity == draftIdentity, threadID == nil || enabled, catalogReady, let catalog,
                  lockedProviderID == nil || lockedProviderID == provider.id,
                  catalog.providers.contains(provider), provider.models.contains(model) else {
                throw ComposerProblem("The model or its settings changed. Check the model before sending.")
            }
            if threadID == nil, provider.status == "error" {
                throw ComposerProblem("This provider is unavailable.")
            }
            guard let initial = selection ?? current ?? catalog.selection(modelSelection: [
                "instanceId": .string(provider.id), "model": .string(model.id)
            ]) else { throw WorkspaceError.noModel }
            ComposerModelKey(provider.id, model.id).remember(in: environmentID)
            // Hosts without discovery metadata can still use a real Default by choosing it on this connection.
            confirmedDuringDiscovery = provider.checkingModels
            choose(startingWith: initial) { choice in
                if choice.model != model.id || choice.instanceId != provider.id {
                    choice.options = [:]
                } else if self.threadID == nil {
                    choice.options = choice.options.filter { model.supports($0.key, value: $0.value) }
                }
                choice.instanceId = provider.id
                choice.model = model.id
                if !provider.runtimeModes.contains(choice.runtimeMode),
                   self.threadID == nil || catalog.runtimeModeDenial(choice.runtimeMode) == nil {
                    choice.runtimeMode = provider.runtimeModes.first ?? "approval-required"
                }
                if !provider.supportsPlan { choice.interactionMode = "default" }
            }
        }
        let nav = UINavigationController(rootViewController: list)
        updateModelOptions(list)
        nav.modalPresentationStyle = .pageSheet
        nav.sheetPresentationController?.detents = [.medium(), .large()]
        nav.sheetPresentationController?.selectedDetentIdentifier = .large
        nav.sheetPresentationController?.prefersGrabberVisible = true
        if let workspace = (parent as? ChatController)?.workspace {
            list.onRetry = { [weak workspace, weak nav] in
                guard let workspace else { return }
                if workspace.requiresSignIn {
                    nav?.dismiss(animated: true) { workspace.retry() }
                } else {
                    workspace.retry()
                }
            }
            workspace.placeSheet(nav)
            if workspace.hasHinge { nav.preferredContentSize.height = 520 }
        }
        present(nav, animated: true)
    }

    private var modelOptionsTitle: String?
    private var showsPromptEffort: Bool?

    // A restart can change the request. Only the provider can confirm what ran.
    private var otherRunningModel: String? {
        guard running, let runningModel else { return nil }
        let key = runningModel.key.favoriteRow(in: catalog?.providers)
        let choice = rawSelection.map { ComposerModelKey($0.instanceId, $0.model).favoriteRow(in: catalog?.providers) }
        guard key != choice else { return nil }
        let active = catalog?.providers.first { $0.id == key.provider }
        let label = active?.models.first { $0.id == key.model }?.name ?? active?.hiddenModelNames[key.model]
        var name = label ?? String(localized: "Unlisted model")
        if let active, active.id != choice?.provider || label == nil { name = "\(active.name) · \(name)" }
        return runningModel.reported ? String(localized: "Reported · \(name)") : String(localized: "Turn request · \(name)")
    }

    private func updateModelOptions(_ list: ModelPickerController) {
        let menu = modelOptionsTitle.map { _ in
            UIMenu(children: [UIDeferredMenuElement.uncached { [weak self, draftIdentity] done in
                guard let self, self.draftIdentity == draftIdentity, !savingEdit, threadID == nil || enabled else {
                    done([])
                    return
                }
                done(modelItems())
            }])
        }
        let heading = [destination, otherRunningModel].compactMap { $0 }.joined(separator: "\n")
        list.setOptions(modelOptionsTitle, destination: heading.isEmpty ? nil : heading, menu: menu)
    }

    private func refreshPromptEffort() {
        guard let showsPromptEffort else { return }
        let effort = PromptEffort(draft.text)
        if let message = notice.text, effort != .body, message == PromptEffort.warning { error(nil) }
        if showsPromptEffort != (effort != .ordinary) { renderControls() }
    }

    private func renderControls() {
        let choice = selection
        let display = displayedModel
        let checking = String(localized: "Checking model…")
        let needsChoice = threadID == nil && enabled && !canLaunch && !display.checking
        let name = needsChoice ? String(localized: "Select model")
            : display.name ?? (display.checking || !catalogReady ? checking : String(localized: "Select model"))
        let plan = choice?.interactionMode == "plan"
        let access = choice?.runtimeMode ?? ""
        let settings = model?.options ?? []
        let promptOption = model?.promptOption
        showsPromptEffort = promptOption.map { _ in PromptEffort(draft.text) != .ordinary }
        let primary = promptOption ?? settings.first { $0.id.localizedCaseInsensitiveContains("effort") } ?? settings.first
        let effort = primary.map { option in
            if showsPromptEffort == true { return option.promptLabel }
            let value = choice?.options[option.id] ?? option.defaultValue
            return option.choices.first { $0.value == value }?.name ?? option.name
        }
        let detail = display.checking ? (display.name == nil ? nil : checking) : (needsChoice ? nil : effort)
        let account = provider?.name ?? (modelHint ?? pendingHint)?.providerName
        models.isEnabled = !savingEdit && (threadID == nil || enabled) && catalog?.providers.isEmpty == false
        let active = otherRunningModel
        let title = active == nil ? name : String(localized: "Draft · \(name)")
        models.configuration = modelLabel(title, turn: active)
        models.largeContentTitle = [title, active].compactMap { $0 }.joined(separator: "\n")
        models.titleLabel?.adjustsFontSizeToFitWidth = true
        models.titleLabel?.minimumScaleFactor = 0.82
        models.accessibilityLabel = needsChoice || display.name == nil ? name : String(localized: "Model, \(name)")
        if active != nil { models.accessibilityLabel = String(localized: "Draft model, \(name)") }
        models.accessibilityValue = [active,
                                     account == name ? nil : account, needsChoice ? draft.modelHint?.name : detail,
                                     plan ? String(localized: "Plan") : nil, accessLabel(access), destination]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
        stop.accessibilityValue = destination
        editor.placeholder.text = running ? String(localized: "Follow up…") :
            plan ? String(localized: "What should we plan?") : String(localized: "Ask anything")
        editor.accessibilityLabel = destination.map { String(localized: "Message \($0)…") } ?? String(localized: "Message")
        let editing = draft.edit != nil
        let options = [plan && !editing ? String(localized: "Plan") : nil, detail, editing ? nil : accessLabel(access)]
            .compactMap { $0 }.filter { !$0.isEmpty }
        modelOptionsTitle = catalogReady && !needsChoice && !display.checking && provider != nil && !options.isEmpty
            ? options.joined(separator: " · ") : nil
        if let modelPicker { updateModelOptions(modelPicker) }
        add.menu = UIMenu(title: destination ?? "", children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.addItems() ?? [])
        }])
        updateSend()
    }

    private func updateDeliveryMenu(_ followUp: ComposerFollowUp?) {
        let live = followUp != nil && !offline
        let offersChoice = live && canSteerMessage
        let offersStop = live && canStop && !stopping
        editor.alternateTitle = offersChoice ? followUp?.alternate.title : nil
        send.accessibilityValue = destination
        send.accessibilityHint = offersStop ? String(localized: "Touch and hold for delivery options or Stop.")
            : offersChoice ? String(localized: "Touch and hold for other delivery options.") : nil
        let hasMenu = offersChoice || offersStop
        guard hasMenu != (send.menu != nil) else { return }
        send.menu = hasMenu ? UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            guard let self, let choice = self.followUp, !self.offline else { done([]); return }
            let run = (self.parent as? ChatController)?.thread?.activeRunId
            let actions = self.canSteerMessage ? ComposerFollowUp.allCases : [choice]
            var items: [UIMenuElement] = actions.map { action in
                UIAction(title: action.title, image: UIImage(systemName: action.symbol),
                         state: action == choice ? .on : .off) { [weak self, identity = self.draftIdentity] _ in
                    guard let self, draftIdentity == identity else { return }
                    guard self.followUp != nil, action == .queue || canSteerMessage, !offline,
                          (parent as? ChatController)?.thread?.activeRunId == run else {
                        error(String(localized: "The turn changed. Check your follow-up before sending."))
                        return
                    }
                    submit(action)
                }
            }
            if let stop = self.stopAction { items.append(UIMenu(options: .displayInline, children: [stop])) }
            done(items)
        }]) : nil
    }

    private func modelLabel(_ name: String, turn: String?) -> UIButton.Configuration {
        let font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(
            for: .systemFont(ofSize: 14, weight: .medium), compatibleWith: traitCollection)
        var config = UIButton.Configuration.plain()
        config.attributedTitle = AttributedString(name, attributes: AttributeContainer().font(font))
        config.titleLineBreakMode = .byTruncatingMiddle
        if let turn {
            let caption = UIFont.preferredFont(forTextStyle: .caption1, compatibleWith: traitCollection)
            config.attributedSubtitle = AttributedString(turn, attributes: AttributeContainer().font(caption))
            config.subtitleLineBreakMode = .byTruncatingMiddle
            config.titleAlignment = .trailing
        }
        config.image = models.isEnabled ? modelChevron : nil
        config.imagePlacement = .trailing
        config.imagePadding = 4
        config.baseForegroundColor = .label
        config.contentInsets = .init(top: 0, leading: 5, bottom: 0, trailing: 5)
        return config
    }

    private func accessLabel(_ value: String) -> String {
        switch value {
        case "approval-required": String(localized: "Ask for approval")
        case "auto-accept-edits": String(localized: "Auto-accept edits")
        case "auto": String(localized: "Auto")
        case "full-access": String(localized: "Full access")
        default: value
        }
    }

    private func addItems() -> [UIMenuElement] {
        [
            UIAction(title: String(localized: "Photos"), image: UIImage(systemName: "photo")) { [weak self] _ in
                if let self { picker.photos(from: self, receive: receiveAttachments()) }
            },
            UIAction(title: String(localized: "Files"), image: UIImage(systemName: "folder")) { [weak self] _ in
                if let self { picker.files(from: self, receive: receiveAttachments()) }
            },
        ]
    }

    private func removeEffortPrefix(_ length: Int) -> Bool {
        let range = NSRange(location: 0, length: length)
        guard draft.references?.contains(where: { $0.range.location < length }) != true else { return false }
        var next = draft
        next.text = (draft.text as NSString).substring(from: length)
        next.adjustReferences(replacing: range, delta: -length)
        // A newly exposed code fence can invalidate a reference even when the label did not move into the edit.
        if draft.references != nil {
            let before = draft.message.wire, after = next.message.wire
            guard before.context == after.context, before.text.utf16.dropFirst(length).elementsEqual(after.text.utf16) else { return false }
        }
        let caret = editor.selectedRange
        guard Range(caret, in: draft.text) != nil else { return false }
        let start = max(0, caret.location - length)
        draft = next
        displayDraftText()
        editor.selectedRange = NSRange(location: start, length: max(0, NSMaxRange(caret) - length - start))
        return true
    }

    private func modelItems() -> [UIMenuElement] {
        var sections: [UIMenuElement] = []
        let selected = selection
        let settings = model?.options ?? []
        let primary = model?.promptOption
        let prompt = draft.text
        for option in settings {
            let effort = option.id == primary?.id ? PromptEffort(prompt) : .ordinary
            let value = effort == .ordinary ? selected?.options[option.id] ?? option.defaultValue : nil
            let items = option.selectable.map { item in
                UIAction(title: item.name, state: item.value == value ? .on : .off) { [weak self, draftIdentity] _ in
                    guard let self, self.draftIdentity == draftIdentity, !sendBusy, draft.pendingSend == nil,
                          let model, model.options == settings, selection == selected,
                          editor.isEditable, editor.markedTextRange == nil, let key = draftKey,
                          draft.text.utf8.elementsEqual(prompt.utf8), editor.text.utf8.elementsEqual(prompt.utf8),
                          ComposerDrafts.readIfValid(key) == draft else { return }
                    switch effort {
                    case .body: error(PromptEffort.warning); return
                    case .prefix(let count):
                        guard removeEffortPrefix(count) else { error(PromptEffort.warning); return }
                    case .ordinary: break
                    }
                    choose {
                        $0 = model.resolvingPromptOptions($0, includeDefaults: true)
                        $0.options[option.id] = item.value
                    }
                }
            }
            let title = effort == .ordinary ? option.name : option.name + " · " + option.promptLabel
            sections.append(UIMenu(title: title, options: settings.count == 1 ? .displayInline : [], children: items))
        }
        if draft.edit != nil { return sections }
        if provider?.supportsPlan == true {
            let plan = selection?.interactionMode == "plan"
            sections.append(UIAction(title: String(localized: "Plan mode"), image: UIImage(systemName: "list.clipboard"),
                                     state: plan ? .on : .off) { [weak self] _ in
                self?.setInteractionMode(plan ? "default" : "plan")
            })
        }
        if let provider { sections.append(permissionMenu(for: provider)) }
        if catalog?.supportsTargetedSteer == true {
            let actions = ComposerFollowUp.allCases.map { action in
                UIAction(title: action.title, state: preferences.followUp == action ? .on : .off) { _ in
                    ChatInputPreferences.current.followUp = action
                }
            }
            sections.append(UIMenu(title: String(localized: "Default follow-up"), options: .displayInline, children: actions))
        }
        return sections
    }

    private func permissionMenu(for provider: ChatProvider) -> UIMenu {
        let deferred = UIDeferredMenuElement.uncached { [weak self] done in
            guard let self, let target, catalogReady, self.provider?.id == provider.id else { done([]); return }
            let folder = cwd
            let socket = catalog?.synchronizedSocketID
            Task { [weak self] in
                var limits: [JSON] = []
                if provider.driver == "claudeAgent", provider.supportedRuntimeModes.contains("auto"),
                   let folder, !folder.isEmpty {
                    limits = await Self.permissionLimits(rpc: target.rpc, instance: provider.id, folder: folder)
                }
                guard let self, self.target?.id == target.id, self.target?.rpc === target.rpc,
                      catalogReady, catalog?.synchronizedSocketID == socket, cwd == folder,
                      self.provider == provider, draft.edit == nil else { done([]); return }
                done(provider.supportedRuntimeModes.map { mode in
                    let reason = self.catalog?.runtimeModeDenial(mode) ?? Self.limitReason(mode, in: limits)
                    return UIAction(title: self.accessLabel(mode), subtitle: reason,
                                    attributes: reason == nil ? [] : .disabled,
                                    state: self.selection?.runtimeMode == mode ? .on : .off) { [weak self] _ in
                        guard let self, self.target?.id == target.id, self.target?.rpc === target.rpc,
                              catalogReady, catalog?.synchronizedSocketID == socket, cwd == folder,
                              self.provider?.id == provider.id, self.provider?.runtimeModes.contains(mode) == true,
                              draft.edit == nil, reason == nil else { return }
                        choose { $0.runtimeMode = mode }
                    }
                })
            }
        }
        return UIMenu(title: String(localized: "Permissions"), subtitle: selection.map { accessLabel($0.runtimeMode) },
                      image: UIImage(systemName: "shield"), children: [deferred])
    }

    // The folder lookup is advisory. A slow or older host must not hold the menu open.
    private static func permissionLimits(rpc: RPCClient, instance: String, folder: String) async -> [JSON] {
        await withTaskGroup(of: [JSON].self) { group in
            defer { group.cancelAll() }
            group.addTask {
                let reply = try? await rpc.call("server.getProviderRuntimeModeLimits", [
                    "instanceId": .string(instance), "cwd": .string(folder)
                ])
                return reply?["limits"].array ?? []
            }
            group.addTask {
                try? await Task.sleep(for: .milliseconds(900))
                return []
            }
            return await group.next() ?? []
        }
    }

    private static func limitReason(_ mode: String, in limits: [JSON]) -> String? {
        guard let limit = limits.first(where: { $0["mode"].string == mode }) else { return nil }
        switch limit["reason"].string {
        case "managed-settings": return String(localized: "Off in your organization’s settings")
        case "user-settings": return String(localized: "Off in your account settings")
        case "project-settings": return String(localized: "Off in project settings")
        default: return String(localized: "Off in provider settings")
        }
    }

    private var canSteerMessage: Bool {
        supportsSteer && draft.freshContext != true &&
            (!draft.attachments.isEmpty || SlashInput.commandName(in: draft.text) == nil)
    }

    private var followUp: ComposerFollowUp? {
        guard running, draft.edit == nil else { return nil }
        if let command = SlashInput.commandName(in: draft.text)?.lowercased(),
           ComposerCommands.localOnly.contains(command) { return nil }
        return preferences.action(running: running, supportsSteer: canSteerMessage,
                           redirectingApproval: redirectingApproval)
    }

    private func actionButton(_ symbol: String, foreground: UIColor, background: UIColor) -> UIButton.Configuration {
        var config = UIButton.Configuration.filled()
        config.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
        config.baseForegroundColor = foreground
        config.baseBackgroundColor = background
        config.cornerStyle = .capsule
        config.contentInsets = .zero
        config.background.backgroundInsets = .init(top: 6, leading: 6, bottom: 6, trailing: 6)
        return config
    }

    var sendBusy: Bool {
        isRewinding || savingEdit || importing || deliveringMessage || target.map { sending.contains($0.id) } == true
    }

    private func updateSend() {
        let editing = draft.edit != nil
        editNotice.isHidden = !editing
        editNotice.isEnabled = !savingEdit && !importing
        freshNotice.isHidden = draft.freshContext != true
        editor.placeholder.isHidden = editor.textStorage.length > 0
        let busy = sendBusy
        let hasContent = draft.hasContent
        if threadID == nil {
            (parent as? ChatController)?.updateCopyAvailability(!busy && draft.hasUnsentWork)
        }
        let offline = self.offline
        let problem = offline ? (hasContent && !busy ? offlineProblem : nil) : draftProblem
        updateOfflineButton(problem: problem)
        updateSavedDraftButton()
        column.includeVisibleRows()
        let canQueue = offline && draft.pendingSend == nil && draft.queue.first?.paused != true &&
            (parent as? ChatController)?.thread?.archivedAt == nil && problem == nil
        let readyForMessage = threadID == nil ? canLaunch : selection != nil && (parent as? ChatController)?.workspaceMissing != true
        let online = enabled && draft.queue.isEmpty && (editing || readyForMessage)
        let ready = !draftUnavailable && !busy && hasContent && problem == nil && (offline ? canQueue : online)
        let followUp = self.followUp
        updateDeliveryMenu(followUp)
        editor.submitTitle = offline ? String(localized: "Send when connected")
            : editing ? String(localized: "Update queued message") : followUp?.title ?? String(localized: "Send")
        send.accessibilityLabel = editor.submitTitle
        let action = busy || offline || !hasContent ? nil : followUp
        let symbol = busy ? "ellipsis" : offline ? "clock.arrow.circlepath" : editing ? "checkmark" : action?.symbol ?? "arrow.up"
        if sendSymbol != symbol {
            // A remote edit can turn Save into Send while the user's finger is down.
            if send.isTracking { send.cancelTracking(with: nil) }
            sendSymbol = symbol
            var config = actionButton(symbol, foreground: .appBackground, background: .label)
            if let action {
                let title = action == .steer ? String(localized: "Steer") : String(localized: "Queue")
                let font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(
                    for: .systemFont(ofSize: 14, weight: .semibold), maximumPointSize: 20, compatibleWith: traitCollection)
                config.image = nil
                config.attributedTitle = AttributedString(title, attributes: AttributeContainer().font(font))
                config.titleLineBreakMode = .byTruncatingTail
                sendWidth.constant = ceil((title as NSString).size(withAttributes: [.font: font]).width) + 30
            } else { sendWidth.constant = 44 }
            send.configuration = config
        }
        let showStop = running && !editing && !hasContent && !busy
        if send.isHidden != showStop {
            if send.isTracking { send.cancelTracking(with: nil) }
            if stop.isTracking { stop.cancelTracking(with: nil) }
            send.isHidden = showStop
        }
        stop.isEnabled = canStop && !stopping
        stop.isHidden = !showStop
        send.isEnabled = ready
        updateInputLayout()
    }

    private func validateReferences(in wire: (text: String, context: JSON?)) -> Bool {
        if wire.text.utf16.count > ComposerDraft.maxInputLength {
            error(String(localized: "Messages can contain up to 120,000 characters."))
            return false
        }
        if (wire.context?["records"].array?.count ?? 0) > 200 {
            error(String(localized: "Remove some references before sending."))
            return false
        }
        return true
    }

    private func prepareText() -> (text: String, side: Bool)? {
        let wire = draft.message.wire
        let text = wire.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let command = SlashInput(text) else { return (text, false) }
        if command.name == "compact" && (threadID == nil || !draft.attachments.isEmpty) {
            error(String(localized: "Use /compact in an existing thread without attachments."))
            return nil
        }
        guard ComposerCommands.reserved.contains(command.name) else { return (text, false) }
        guard localCommands.contains(command.name) else {
            error(String(localized: "This command is unavailable here."))
            return nil
        }
        if command.name == "side" || command.name == "btw" {
            guard !command.arguments.isEmpty || !draft.attachments.isEmpty else {
                error(String(localized: "Add a question for the side chat."))
                return nil
            }
            return (command.arguments, true)
        }
        let arguments = ComposerReference.decode(command.arguments, context: wire.context ?? .null)
        draft.text = arguments.text
        draft.references = arguments.references
        displayDraftText()
        textViewDidChange(editor)
        runLocal(command.name)
        guard ["plan", "default"].contains(command.name), draft.hasContent else { return nil }
        return (command.arguments, false)
    }

    private var activeSubscription: RPCSubscription? { (parent as? ChatController)?.activeSubscription }

    private func submit(_ intent: ComposerFollowUp? = nil, fromKeyboard: Bool = false) {
        guard send.isEnabled else { return }
        if offline { queueOffline(); return }
        if let command = SlashInput(draft.text.trimmingCharacters(in: .whitespacesAndNewlines)),
           command.name == "feedback", provider?.driver == "codex" || provider?.driver == nil {
            confirmFeedback(command.arguments)
            return
        }
        if draft.edit != nil { saveEdit(); return }
        // Local commands can change the draft. Keep the delivery choice the user tapped.
        let action = preferences.action(running: running, supportsSteer: canSteerMessage,
                                        redirectingApproval: redirectingApproval, override: intent)
        guard let target, let prepared = prepareText(), let selection else { return }
        let side = prepared.side
        var text = prepared.text
        var submitted = draft
        if side || redirectingApproval { submitted.freshContext = nil }
        let provider = provider
        let cwd = cwd
        let subscription = activeSubscription
        let sideCheckout: JSON?
        do { sideCheckout = side ? try (parent as? ChatController)?.queueCheckout() : nil }
        catch { self.error(error.localizedDescription); return }
        let delivery: MessageDelivery
        switch side ? nil : action {
        case .steer:
            guard let id = (parent as? ChatController)?.thread?.activeRunId else {
                error(String(localized: "The turn changed. Check your follow-up before sending."))
                return
            }
            delivery = .steer(runID: id)
        case .queue: delivery = .queue
        case nil: delivery = .start
        }
        guard validateReferences(in: (text, submitted.message.context)) else { return }
        sending.insert(target.id)
        error(nil)
        updateSend()
        UIImpactFeedbackGenerator(style: .light, view: send).impactOccurred()
        Task {
            defer {
                sending.remove(target.id)
                if let id = promoted.removeValue(forKey: target.id) { sending.remove(id) }
                updateSend()
            }
            do {
                if SlashInput(text) != nil, let provider, let cwd {
                    let commands = await workspaceCommands.load(provider: provider, cwd: cwd, rpc: target.rpc)
                    text = commands.expandingSkill(in: text)
                }
                if side {
                    guard let onSideChat, let sideCheckout else { throw WorkspaceError.unavailable }
                    try validateSelection(selection)
                    let uploads = try await upload(submitted.attachments)
                    guard enabled, subscription == activeSubscription else { throw RPCSubscription.changed }
                    try await onSideChat(ComposerSubmission(text: text, attachments: uploads, selection: selection,
                                                           checkout: sideCheckout, context: try submitted.message.uploadedContext(uploads)))
                    try acknowledge(submitted.message, clearPending: false)
                } else {
                    guard let onSubmit else { throw WorkspaceError.unavailable }
                    guard enabled, subscription == activeSubscription else { throw RPCSubscription.changed }
                    try await onSubmit(DraftSubmission(message: submitted.message, workspace: submitted.workspace,
                                                       text: text, selection: selection, delivery: delivery))
                }
                ComposerModelKey(selection.instanceId, selection.model).remember(in: environmentID)
                if ["/reload-skills", "/reload-plugins"].contains(text.lowercased()) { workspaceCommands.invalidate(fresh: true) }
                lastUpload = nil
                let id = promoted[target.id] ?? target.id
                guard self.target?.id == id else { return }
                if !fromKeyboard, draft.text.isEmpty, draft.attachments.isEmpty, !importing {
                    editor.resignFirstResponder()
                }
                suggest()
            } catch {
                if self.target?.id == target.id { self.error(error.localizedDescription) }
            }
        }
    }

    private func confirmFeedback(_ reason: String) {
        guard draft.edit == nil else {
            error(String(localized: "Run this command outside the queued message."))
            return
        }
        guard draft.attachments.isEmpty, draft.references?.isEmpty != false else {
            error(String(localized: "Remove attachments and references before sending feedback."))
            return
        }
        guard let chat = parent as? ChatController, let thread = chat.thread,
              let session = chat.detail?.thread.raw["activeProviderThreadId"].string, !session.isEmpty else {
            error(String(localized: "Send a message in a Codex thread before submitting feedback."))
            return
        }
        guard let target, let subscription = activeSubscription, let selection, provider?.driver == "codex",
              selection.instanceId == current?.instanceId, catalogReady, !redirectingApproval,
              draft.pendingSend == nil, presentedViewController == nil else {
            error(String(localized: "This command is unavailable here."))
            return
        }
        let warning = String(localized: "Codex will send this thread’s ID, diagnostic logs and any note you entered. Logs may contain private code.")
        let source = visibleApprovalText("\(chat.machineName) · \(thread.title.prefix(96))")
        let note = reason.isEmpty ? "" : "\n\n" + visibleApprovalText(String(reason.prefix(500))) + (reason.count > 500 ? "…" : "")
        let alert = paneConfirmation(title: String(localized: "Send feedback to OpenAI?"),
                                      message: warning + "\n\n" + source + note)
        alert.addAction(UIAlertAction(title: String(localized: "Send feedback"), style: .default) {
            [weak self, weak chat, draftIdentity, submitted = draft] _ in
            guard let self, self.draftIdentity == draftIdentity else { return }
            guard let chat, chat.workspace?.chat === chat, chat.isChatVisible, chat.canCompose,
                  self.threadID == thread.id, chat.threadID == thread.id, chat.thread?.archivedAt == nil,
                  chat.detail?.thread.raw["activeProviderThreadId"].string == session,
                  self.target?.id == target.id, self.target?.rpc === target.rpc, chat.rpc === target.rpc,
                  self.activeSubscription == subscription,
                  catalogReady, catalog?.synchronizedSocketID == subscription.socketID, provider?.driver == "codex",
                  self.selection == selection, current?.instanceId == selection.instanceId,
                  send.isEnabled, !redirectingApproval, editor.markedTextRange == nil,
                  draft == submitted, ComposerDrafts.readIfValid(target.id) == submitted else {
                error(String(localized: "The chat changed. Check your feedback before sending."))
                return
            }
            var payload: JSON = ["threadId": .string(thread.id)]
            if !reason.isEmpty { payload["reason"] = .string(reason) }
            uploadFeedback(payload, on: subscription)
        })
        present(alert, animated: true)
    }

    private func uploadFeedback(_ payload: JSON, on subscription: RPCSubscription) {
        guard let target else { return }
        sending.insert(target.id)
        showNotice(String(localized: "Sending feedback to OpenAI…"), color: .secondaryLabel)
        updateSend()
        Task { [draftIdentity, submitted = draft] in
            defer { sending.remove(target.id); updateSend() }
            do {
                let result = try await target.rpc.call("provider.uploadFeedback", payload, whileActive: subscription)
                guard self.draftIdentity == draftIdentity else { return }
                guard let id = result["feedbackId"].string, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    error(String(localized: "Feedback delivery was not confirmed."))
                    return
                }
                if draft == submitted, editor.markedTextRange == nil, ComposerDrafts.readIfValid(target.id) == submitted {
                    draft.text = ""
                    displayDraftText()
                    save()
                    persist()
                    suggest(force: true)
                }
                let receipt = id.wholeMatch(of: #/[A-Za-z0-9_-]{1,128}/#) != nil
                    ? String(localized: "Feedback sent to OpenAI. Thread ID \(id)") : String(localized: "Feedback sent")
                showNotice(receipt, color: .additionInk)
            } catch {
                guard self.draftIdentity == draftIdentity else { return }
                self.error((error as? RPCError)?.detail["_tag"] == "ProviderUploadFeedbackError"
                    ? String(localized: "Could not send feedback to OpenAI.")
                    : String(localized: "Feedback delivery was not confirmed."))
            }
        }
    }

    private var canStop: Bool {
        running && (parent as? ChatController)?.canStopTurn == true
    }

    var stopAction: UIAction? {
        guard canStop, !stopping, let chat = parent as? ChatController,
              let run = chat.thread?.activeRunId else { return nil }
        let identity = draftIdentity
        let machine = visibleApprovalText(chat.machineName)
        let project = visibleApprovalText(chat.checkoutProject ?? CheckoutPath.folderName(chat.cwd))
        let checkout = [project, chat.thread?.branch.map(visibleApprovalText)].compactMap { $0 }.joined(separator: " · ")
        return UIAction(title: String(localized: "Stop on \(machine)"), subtitle: checkout,
                        image: UIImage(systemName: "stop.fill"), identifier: .stopTurn, attributes: .destructive) { [weak self] _ in
            guard let self, draftIdentity == identity, (parent as? ChatController)?.thread?.activeRunId == run else { return }
            interrupt()
        }
    }

    func cancelTurnTracking() {
        // A queued turn can replace the current one without changing either button.
        if stop.isTracking { stop.cancelTracking(with: nil) }
        if send.isTracking { send.cancelTracking(with: nil) }
        send.contextMenuInteraction?.dismissMenu()
    }

    private func interrupt() {
        guard canStop, stop.isEnabled, let chat = parent as? ChatController,
              let run = chat.thread?.activeRunId else { return }
        guard chat.stopIncludesOtherWork else { stopTurn(run); return }
        let message = String(localized: "This can also stop background work and follow-ups in delegated threads, including on other machines.")
        let alert = chat.paneConfirmation(title: String(localized: "Stop work in this thread?"),
                                          message: chat.checkoutLabel + "\n" + message)
        alert.addAction(UIAlertAction(title: String(localized: "Stop"), style: .destructive) { [weak self, identity = draftIdentity] _ in
            guard let self, draftIdentity == identity else { return }
            stopTurn(run)
        })
        chat.present(alert, animated: true)
    }

    private func stopTurn(_ run: String) {
        guard canStop, stop.isEnabled, let onInterrupt,
              (parent as? ChatController)?.thread?.activeRunId == run else { return }
        let id = target?.id
        stopping = true
        stop.isEnabled = false
        Task {
            guard target?.id == id else { return }
            defer { if target?.id == id { stopping = false; stop.isEnabled = canStop } }
            guard canStop, (parent as? ChatController)?.thread?.activeRunId == run else { return }
            do { try await onInterrupt(run) }
            catch {
                guard target?.id == id else { return }
                if draftUnavailable { parent?.reportFailure(error) }
                else { self.error(error.localizedDescription) }
            }
        }
    }

    override var keyCommands: [UIKeyCommand]? {
        var commands = [UIKeyCommand(title: String(localized: "Select model"), action: #selector(showModels), input: "m", modifierFlags: [.command, .shift])]
        if canStop {
            commands.append(UIKeyCommand(title: String(localized: "Stop turn"), action: #selector(stopFromKeyboard), input: ".", modifierFlags: .command))
        }
        return commands
    }

    @objc private func stopFromKeyboard() { interrupt() }
}

private extension ComposerViewController {
    func suggest(force: Bool = false) {
        let caret = editor.selectedRange
        let inReference = draft.references?.contains { $0.range.location < caret.location && NSMaxRange($0.range) >= caret.location } == true
        let next = editor.isFirstResponder && !inReference && editor.markedTextRange == nil
            ? ComposerTrigger(text: editor.text, selection: caret) : nil
        guard force || next != activeTrigger else { return }
        activeTrigger = next
        search?.cancel()
        guard let trigger = next else { suggestions.show([]); return }
        if trigger.marker == "/" || trigger.marker == "$" {
            guard let provider, let cwd, let rpc = target?.rpc else {
                showCommands(.init(snapshot: [:], driver: nil), for: trigger)
                return
            }
            if let cached = workspaceCommands.cached(provider: provider, cwd: cwd) {
                showCommands(cached, for: trigger)
                return
            }
            showCommands(.init(snapshot: provider.machineCommands, driver: provider.machineCommands["driver"].string), for: trigger)
            search = Task { [weak self, workspaceCommands] in
                let catalog = await workspaceCommands.load(provider: provider, cwd: cwd, rpc: rpc)
                guard !Task.isCancelled else { return }
                self?.showCommands(catalog, for: trigger)
            }
        } else {
            suggestions.show([])
            search = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(trigger.marker == "#" ? 180 : 120)) }
                catch { return }
                await self?.suggestReferences(trigger)
            }
        }
    }

    func suggestReferences(_ trigger: ComposerTrigger) async {
        guard let target, let chat = parent as? ChatController, let host = chat.workspace,
              host.environment.id == environmentID, !host.requiresSignIn else { return }
        let project = chat.project
        let socket = host.socketID
        let permissions = host.environment.permissions
        let read = permissions.contains("orchestration:read")
        let query = ThreadSearchQuery.trim(trigger.query)
        func current() -> Bool {
            !Task.isCancelled && activeTrigger == trigger && self.target?.id == target.id &&
                chat.workspace === host && host.socketID == socket && chat.project.id == project.id && !host.requiresSignIn
        }
        if trigger.marker == "#" {
            guard read else { return }
            let entries = await ComposerMatches.pullRequests(query, project: project,
                links: chat.thread?.raw["pullRequests"].array ?? [], rpc: host.shellReady ? target.rpc : nil)
            guard current() else { return }
            guard ComposerMatches.repository(chat.project) == ComposerMatches.repository(project) else {
                suggest(force: true)
                return
            }
            suggestions.show(entries.compactMap { entry in
                guard let record = ComposerReference.pullRequest(entry), let title = entry["title"].string,
                      let label = record["label"].string else { return nil }
                return suggestion(label + " " + title, detail: entry["repository"].string,
                                  image: UIImage(systemName: "arrow.triangle.pull")) { [weak self] in
                    self?.chooseReference(record, for: trigger)
                }
            })
            return
        }
        let multiMachineDeadline = ContinuousClock.now + .milliseconds(60)
        let path = host.shellReady && permissions.contains("filesystem:read") ? cwd : nil
        async let paths = ComposerMatches.paths(query, cwd: path, rpc: target.rpc)
        var links: [String: String] = [:]
        if read, !query.isEmpty, host.catalogReady, host.catalog?.supportsHandoff == true,
           let result = try? await target.rpc.call("peerLinks.names") {
            links = ComposerMatches.links(result, excluding: host.environment.id)
        }
        guard current() else { return }
        let machines = [host] + (host.sessions?.machines ?? []).filter { links[$0.environment.id] != nil && $0.shellReady }
        func source(_ machine: WorkspaceController) -> ComposerMatches.Source? {
            let id = machine.environment.id
            guard machine.environment.permissions.contains("orchestration:read"), !machine.requiresSignIn,
                  machine.sidebar.hasTagSettings, machine === host ||
                  (machine.shellReady && host.sessions?.machine(id) === machine && host.catalogReady &&
                   host.catalog?.supportsHandoff == true && links[id] != nil) else { return nil }
            return .init(id: id, name: links[id], shell: machine.snapshot, tags: machine.sidebar.tagVisibility)
        }
        let sources = machines.compactMap(source)
        var threads = await ComposerMatches.threads(sources, query: query, excluding: threadID)
        let entries = await paths
        guard current() else { return }
        let projects = read ? ComposerMatches.projects(host.snapshot.projects, query: query,
                                                       scratchRoot: host.sidebar.scratchWorkspaceRoot) : []
        let linked = links.filter { $0.value.localizedStandardContains(query) }.sorted { $0.value < $1.value }
        let machineButtons = linked.prefix(5).map { id, name in
            suggestion(name, detail: String(localized: "Linked machine"), image: UIImage(systemName: "desktopcomputer")) { [weak self] in
                self?.chooseReference(ComposerReference.machine(id, name: name), for: trigger)
            }
        }
        let projectButtons = projects.map { project in
            suggestion(project.title, detail: project.workspaceRoot, image: UIImage(systemName: "folder"), path: true) { [weak self] in
                self?.replace(trigger, with: ComposerTrigger.link(project.workspaceRoot))
            }
        }
        let files = entries.compactMap { entry -> UIButton? in
            guard let path = entry["path"].string else { return nil }
            let name = (path as NSString).lastPathComponent
            let folder = (path as NSString).deletingLastPathComponent
            let symbol = entry["kind"].string == "directory" ? "folder" : "doc"
            return suggestion(name, detail: folder.isEmpty ? nil : folder, image: UIImage(systemName: symbol), path: true) { [weak self] in
                self?.replace(trigger, with: ComposerTrigger.link(path))
            }
        }
        let other = machineButtons + modelMentions(trigger) + projectButtons + files
        func show(_ matches: [ComposerMatches.ThreadMatch]) {
            let buttons = matches.map { match in
                suggestion(match.thread.title, detail: match.detail, image: UIImage(systemName: "bubble.left")) { [weak self] in
                    let record = ComposerReference.thread(match.thread, on: match.machine)
                    self?.chooseReference(record, for: trigger, match: match)
                }
            }
            suggestions.show(buttons + other)
        }
        show(threads)
        guard query.utf16.count >= 2, sources.contains(where: { $0.shell.hasOlderSettled }) else { return }
        // The @ trigger already waited 120 ms. Match the 180 ms multi-machine search delay.
        if !links.isEmpty { try? await Task.sleep(until: multiMachineDeadline, clock: .continuous) }
        func canRefresh() -> Bool {
            current() && !suggestions.hasSelection && !suggestions.isTracking &&
                !suggestions.isDecelerating && suggestions.contentOffset.x == 0
        }
        func liveSource(_ machine: WorkspaceController) -> ComposerMatches.Source? {
            guard machine.shellReady, let next = source(machine),
                  let original = sources.first(where: { $0.id == next.id }),
                  original.shell.synchronizedSocketID == next.shell.synchronizedSocketID,
                  original.shell.searchRevision == next.shell.searchRevision else { return nil }
            return next
        }
        guard canRefresh() else { return }
        await withTaskGroup(of: (String, [ThreadSummary]).self) { group in
            for machine in machines {
                guard let candidate = liveSource(machine), candidate.shell.hasOlderSettled,
                      let socket = candidate.shell.synchronizedSocketID else { continue }
                group.addTask { [data = machine.data, id = candidate.id] in
                    (id, (try? await data.search(query, olderTitlesOn: socket)) ?? [])
                }
            }
            // A slow peer must not hold up faster hosts or move a keyboard or touch target.
            for await (id, rows) in group {
                guard canRefresh() else { group.cancelAll(); break }
                guard !rows.isEmpty, let machine = machines.first(where: { $0.environment.id == id }),
                      var next = liveSource(machine) else { continue }
                next.older = rows
                let ranked = await ComposerMatches.threads([next], query: query, excluding: threadID)
                guard canRefresh() else { group.cancelAll(); break }
                guard liveSource(machine) != nil else { continue }
                let latest = ComposerMatches.topThreads(threads.filter { $0.machine != id } + ranked)
                if latest != threads { threads = latest; show(threads) }
            }
        }
    }

    func chooseReference(_ record: JSON, for trigger: ComposerTrigger, match: ComposerMatches.ThreadMatch? = nil) {
        guard let label = ComposerReference.label(record), let target,
              let chat = parent as? ChatController, let host = chat.workspace, !host.requiresSignIn else { return }
        let socket = host.socketID
        let project = chat.project.id
        func accept() {
            guard self.target?.id == target.id, activeTrigger == trigger, chat.project.id == project,
                  host.socketID == socket, !host.requiresSignIn else { return }
            if let match {
                let linked = match.machine != host.environment.id
                guard let machine = linked ? host.sessions?.machine(match.machine) : host,
                      machine.environment.permissions.contains("orchestration:read"), !machine.requiresSignIn,
                      !match.requiresLive || machine.shellReady,
                      match.socket == machine.snapshot.synchronizedSocketID,
                      match.revision == machine.snapshot.searchRevision else { suggest(force: true); return }
                let row = machine.snapshot.threads.first { $0.id == match.thread.id } ?? match.thread
                guard row.title == match.thread.title, !machine.sidebar.visibleThreads([row]).isEmpty,
                      ComposerMatches.eligible(row, linked: linked, excluding: threadID) else { suggest(force: true); return }
            }
            let ref = ComposerReference(range: NSRange(location: 0, length: label.utf16.count), record: record)
            replace(trigger, with: label + " ", reference: ref)
        }
        guard let machine = record["environmentId"].string, machine != host.environment.id else { accept(); return }
        // An unlink can land while a suggestion is visible. Never insert it into a different draft.
        search?.cancel()
        search = Task { [weak self] in
            let names = try? await target.rpc.call("peerLinks.names")
            guard !Task.isCancelled, let self else { return }
            guard host.catalogReady, host.catalog?.supportsHandoff == true,
                  ComposerMatches.links(names ?? .null, excluding: host.environment.id)[machine] != nil else {
                suggest(force: true)
                return
            }
            accept()
        }
    }

    func modelMentions(_ trigger: ComposerTrigger) -> [UIButton] {
        let terms = trigger.query.lowercased().split { ":/-".contains($0) }
        guard terms.joined().count >= 2, let catalog else { return [] }
        var matches: [UIButton] = []
        for provider in catalog.providers {
            for model in provider.models {
                let words = "\(provider.name) \(provider.id) \(model.name) \(model.id)".lowercased()
                    .split { !$0.isLetter && !$0.isNumber && $0 != "." }
                guard terms.allSatisfy({ term in words.contains { $0.hasPrefix(term) } }) else { continue }
                matches.append(suggestion(model.name, detail: provider.name, image: provider.mark) { [weak self] in
                    self?.replace(trigger, with: "model:\(provider.id)/\(model.id) ")
                })
                if matches.count == 8 { return matches }
            }
        }
        return matches
    }

    var localCommands: [String] {
        if draft.edit != nil { return ["model"] }
        var names = ["model"]
        if provider?.supportsPlan == true { names += ["plan", "default"] }
        if threadID != nil {
            if provider?.driver == "codex" { names.append("feedback") }
            if catalog?.supportsFreshContext == true { names.append("clear") }
            if onUsage != nil { names.append("usage-limits") }
            if onSideChat != nil { names += ["side", "btw"] }
        }
        return names
    }

    func setFresh(_ value: Bool) {
        draft.freshContext = value ? true : nil
        save()
        updateSend()
    }

    func runLocal(_ name: String) {
        error(nil)
        switch name {
        case "model": showModels()
        case "clear": setFresh(true)
        case "usage-limits": onUsage?()
        case "plan", "default": setInteractionMode(name)
        default: break
        }
    }

    func showCommands(_ catalog: ComposerCommands, for trigger: ComposerTrigger) {
        let items = catalog.matches(trigger, local: localCommands, inThread: threadID != nil)
        suggestions.show(items.map { item in
            suggestion(item.token, detail: item.detail) { [weak self] in
                guard let self else { return }
                if item.kind == .local, !["side", "btw", "feedback"].contains(item.name) {
                    replace(trigger, with: "")
                    runLocal(item.name)
                } else {
                    replace(trigger, with: item.token + " ")
                }
            }
        })
    }

    func suggestion(_ text: String, detail: String? = nil, image: UIImage? = nil, path: Bool = false,
                    run: @escaping () -> Void) -> UIButton {
        let button = UIButton(type: .system)
        button.configuration = .plain()
        button.configuration?.title = text
        button.configuration?.titleTextAttributesTransformer = .init { incoming in
            var result = incoming
            result.font = .preferredFont(forTextStyle: .subheadline)
            return result
        }
        button.configuration?.titleLineBreakMode = path ? .byTruncatingHead : .byTruncatingTail
        button.configuration?.baseForegroundColor = .label
        button.configuration?.contentInsets = .init(top: 1, leading: 8, bottom: 1, trailing: 8)
        if let detail {
            button.configuration?.subtitle = detail
            button.configuration?.subtitleLineBreakMode = path ? .byTruncatingHead : .byTruncatingTail
            button.configuration?.subtitleTextAttributesTransformer = .init { incoming in
                var result = incoming
                result.font = .preferredFont(forTextStyle: .caption1)
                result.foregroundColor = .secondaryLabel
                return result
            }
        }
        if let image {
            button.configuration?.image = image
            button.configuration?.imagePadding = 6
        }
        button.widthAnchor.constraint(lessThanOrEqualToConstant: 250).isActive = true
        button.addAction(UIAction { [weak self, draftIdentity] _ in
            if self?.draftIdentity == draftIdentity { run() }
        }, for: .touchUpInside)
        return button
    }

    func replace(_ trigger: ComposerTrigger, with text: String, reference: ComposerReference? = nil) {
        guard ComposerTrigger(text: editor.text, selection: editor.selectedRange) == trigger,
              let replacement = trigger.replacement(in: editor.text, with: text) else { return }
        editor.selectedRange = replacement.range
        if let range = editor.selectedTextRange {
            editor.replace(range, withText: replacement.text)
            let offset = replacement.range.location + replacement.text.utf16.count
            let skipSeparator = text.hasSuffix(" ") && !replacement.text.hasSuffix(" ")
            editor.selectedRange = NSRange(location: offset + (skipSeparator ? 1 : 0), length: 0)
            if draft.text != editor.text { textViewDidChange(editor) }
            if let reference { bind([reference], at: replacement.range.location) }
        }
    }
}

// UIKit can start the caret loupe immediately beside the insertion point.
// Let a short tap open the reference, then yield a held finger to text selection.
private final class ReferenceTap: UITapGestureRecognizer {
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        perform(#selector(held), with: nil, afterDelay: 0.4, inModes: [.common])
    }

    @objc private func held() {
        if state == .possible { state = .failed }
    }

    override func reset() {
        NSObject.cancelPreviousPerformRequests(withTarget: self, selector: #selector(held), object: nil)
        super.reset()
    }
}

extension ComposerViewController: UIGestureRecognizerDelegate {
    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        reference(at: touch.location(in: editor)) != nil
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        guard otherGestureRecognizer.view?.isDescendant(of: editor) == true else { return false }
        if let tap = otherGestureRecognizer as? UITapGestureRecognizer { return tap.numberOfTapsRequired == 1 }
        return otherGestureRecognizer is UILongPressGestureRecognizer
    }

    private func reference(at point: CGPoint) -> ComposerReference? {
        guard let references = draft.references, editor.markedTextRange == nil, !sendBusy,
              let position = editor.closestPosition(to: point) else { return nil }
        let offset = editor.offset(from: editor.beginningOfDocument, to: position)
        return references.first { ref in
            guard ref.opensInComposer,
                  offset >= ref.range.location, offset <= NSMaxRange(ref.range),
                  let start = editor.position(from: editor.beginningOfDocument, offset: ref.range.location),
                  let end = editor.position(from: start, offset: ref.range.length),
                  let range = editor.textRange(from: start, to: end) else { return false }
            return editor.selectionRects(for: range).contains {
                !$0.rect.isEmpty && $0.rect.insetBy(dx: -6, dy: -6).contains(point)
            }
        }
    }

    @objc private func tapReference(_ tap: UITapGestureRecognizer) {
        guard presentedViewController == nil, let ref = reference(at: tap.location(in: editor)) else { return }
        if let reader = TerminalContextViewController.reader(for: ref.record, in: (parent as? ChatController)?.workspace) {
            present(reader, animated: true)
        } else {
            openReference(ref)
        }
    }

    func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
        guard let ref = draft.references?.first(where: {
            NSLocationInRange(range.location, $0.range) && NSMaxRange(range) <= NSMaxRange($0.range)
        }), ref.attachmentID != nil || ref.citation != nil || ComposerReference.isReview(ref.record) else { return nil }
        let review = ComposerReference.isReview(ref.record)
        let title = ref.attachmentID != nil ? String(localized: "Open") :
            review ? String(localized: "Edit comment") : String(localized: "Open quote")
        let icon = ref.attachmentID != nil ? "paperclip" : review ? "text.bubble" : "text.quote"
        let open = UIAction(title: title, image: UIImage(systemName: icon)) { [weak self] _ in
            self?.openReference(ref)
        }
        return UIMenu(children: [open] + suggestedActions)
    }

    private func openReference(_ reference: ComposerReference) {
        guard let key = draftKey, !sendBusy, editor.isEditable, editor.markedTextRange == nil,
              presentedViewController == nil, draft.references?.contains(reference) == true else { return }
        if let attachment = draft.target(for: reference) {
            switch attachment {
            case .local(let file): preview(file)
            case .queued(let file, let siblings): onOpenAttachment?(file, siblings)
            }
            return
        }
        let sheet: CitationViewController
        if let citation = reference.citation {
            sheet = CitationViewController(citation: citation)
        } else if ComposerReference.isReview(reference.record) {
            sheet = CitationViewController(review: reference.record)
        } else { return }
        sheet.saveComment = { [weak self, draftIdentity, editingQueuedRunID] note in
            guard let self, self.draftIdentity == draftIdentity, draftKey == key,
                  self.editingQueuedRunID == editingQueuedRunID, !sendBusy, editor.isEditable,
                  editor.markedTextRange == nil, ComposerDrafts.readIfValid(key) == draft else {
                throw reference.changedDraft
            }
            var next = draft
            let range = try next.setComment(note, for: reference)
            applyReferenceEdit(next, selection: NSRange(location: NSMaxRange(range), length: 0))
        }
        let nav = UINavigationController(rootViewController: sheet)
        (parent as? ChatController)?.workspace?.placeSheet(nav)
        present(nav, animated: true)
    }
}

extension ComposerViewController {
    func editQueued(run: JSON, item: JSON, reviewing saved: ComposerDraft.SavedMessage? = nil) {
        guard !isRewinding, !importing, sending.isEmpty, !deliveringMessage, draft.queue.isEmpty, !savingEdit else { return }
        guard draft.pendingSend == nil else {
            error(String(localized: "Check the previous send before changing this draft."))
            return
        }
        if let existing = draft.edit {
            if existing.runID == run["id"].string { focus() }
            else { error(String(localized: "Finish editing the current queued message first.")) }
            return
        }
        if item["textOmitted"] == true, let target, let threadID, let id = item["id"].string {
            Task {
                do {
                    let response = try await target.rpc.call("orchestration.getTurnItem", [
                        "threadId": .string(threadID), "itemId": .string(id),
                    ])
                    let full = response["item"]
                    guard self.target?.id == target.id, full["id"].string == id, full["textOmitted"] != true else {
                        throw ComposerProblem("This queued message cannot be edited.")
                    }
                    editQueued(run: run, item: full, reviewing: saved)
                } catch { self.error(error.localizedDescription) }
            }
            return
        }
        let choice = item["followsThreadSelection"] == true || run["modelSelection"] == .null
            ? current
            : catalog?.selection(modelSelection: run["modelSelection"], runtimeMode: current?.runtimeMode,
                                 interactionMode: current?.interactionMode)
        let edit = QueuedEdit(run: run, item: item, selection: choice)
        if let saved, let key = draftKey {
            let queued = edit.flatMap { isCurrent($0) && $0.revision?.id == saved.queuedMessageID ? $0 : nil }
            presentEditReview(saved, key: key, queued: queued)
            return
        }
        guard let edit, isCurrent(edit) else {
            error(String(localized: "This queued message cannot be edited."))
            return
        }
        save()
        let original = ComposerReference.decode(edit.originalText, context: edit.context)
        draft = ComposerDraft(text: original.text, references: original.references, choice: choice, edit: edit)
        showSwitchedDraft()
    }

    func updateQueuedRuns(_ runs: [JSON], items: [JSON]) {
        queuedRuns = runs
        queuedItems = items
        recoverFinishedEdit()
    }

    private func isCurrent(_ edit: QueuedEdit) -> Bool {
        guard queuedRuns?.contains(where: { $0["id"].string == edit.runID }) == true, let revision = edit.revision,
              let item = queuedItems.first(where: { $0["runId"].string == edit.runID }) else { return false }
        return QueuedMessageRevision(item) == revision
    }

    private func recoverFinishedEdit() {
        guard let edit = draft.edit, queuedRuns != nil, !savingEdit, !importing, !isCurrent(edit) else { return }
        finishEdit(keepChanges: edit.changed(draft), focusEditor: false)
    }

    private func updateSavedDraftButton() {
        guard let messages = draft.savedMessages, let first = messages.first else {
            savedDraft.isHidden = true
            return
        }
        let title = first.fromQueue ? String(localized: "Queue changed · Review edit")
            : messages.count == 1 ? String(localized: "Saved draft") : String(localized: "Saved drafts")
        savedDraft.showsMenuAsPrimaryAction = !first.fromQueue || messages.count > 1
        if savedDraft.configuration?.title != title {
            var config = UIButton.Configuration.plain()
            config.title = title
            config.image = UIImage(systemName: "doc.on.doc")
            config.imagePadding = 6
            config.baseForegroundColor = first.fromQueue ? .warningInk : .tintColor
            savedDraft.configuration = config
        }
        savedDraft.isEnabled = !sendBusy && draft.pendingSend == nil
        savedDraft.isHidden = false
    }

    private func savedDraftMenu() -> [UIMenuElement] {
        guard let key = draftKey, let saved = draft.savedMessages else { return [] }
        return saved.map { item in
            let title = draft.hasContent ? String(localized: "Switch drafts") : String(localized: "Use as draft")
            let swap = UIAction(title: title, image: UIImage(systemName: "arrow.left.arrow.right")) { [weak self] _ in
                self?.takeSavedDraft(item, key: key, discard: false)
            }
            let discard = UIAction(title: String(localized: "Discard"), image: UIImage(systemName: "trash"),
                                   attributes: .destructive) { [weak self] _ in
                guard let self, draftKey == key else { return }
                let alert = paneConfirmation(title: String(localized: "Discard draft?"), message: item.preview)
                alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
                    self?.takeSavedDraft(item, key: key, discard: true)
                })
                present(alert, animated: true)
            }
            if item.fromQueue {
                return UIAction(title: String(localized: "Review edit"), subtitle: item.preview,
                                image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                    self?.reviewEdit(item, key: key)
                }
            }
            return UIMenu(title: item.preview, options: .displayInline, children: [swap, discard])
        }
    }

    private func reviewEdit(_ saved: ComposerDraft.SavedMessage, key: String) {
        guard draftKey == key, !sendBusy, draft.savedMessages?.contains(saved) == true else { return }
        if let id = saved.queuedRunID, let run = queuedRuns?.first(where: { $0["id"].string == id }),
           let item = queuedItems.first(where: { $0["runId"].string == id }), enabled, draft.queue.isEmpty,
           activeSubscription != nil, catalogReady, catalog?.supportsQueuePreconditions == true {
            editQueued(run: run, item: item, reviewing: saved)
        } else {
            presentEditReview(saved, key: key, queued: nil)
        }
    }

    private func presentEditReview(_ saved: ComposerDraft.SavedMessage, key: String, queued: QueuedEdit?) {
        guard presentedViewController == nil, draftKey == key, draft.savedMessages?.contains(saved) == true else { return }
        let replace: (() -> Void)? = queued.map { edit in
            { [weak self, activeSubscription] in
                guard let self, draftKey == key else { return }
                guard let activeSubscription, self.activeSubscription == activeSubscription, enabled, !sendBusy,
                      catalogReady, catalog?.supportsQueuePreconditions == true, draft.queue.isEmpty,
                      ComposerDrafts.readIfValid(key) == draft, isCurrent(edit) else {
                    error(String(localized: "The chat changed. Select the message again."))
                    return
                }
                do {
                    let replacement = try saved.replacing(edit)
                    guard draft.takeSavedMessage(saved, discard: true) else { return }
                    save()
                    draft = replacement
                    showSwitchedDraft()
                    persist()
                } catch { self.error(error.localizedDescription) }
            }
        }
        let review = QueueEditReviewController(saved: saved, queued: queued, catalog: catalog, replace: replace, separate: { [weak self] in
            self?.takeSavedDraft(saved, key: key, discard: false)
        }, discard: { [weak self] in
            self?.takeSavedDraft(saved, key: key, discard: true)
        })
        presentWorkspaceSheet(review)
    }

    private func takeSavedDraft(_ item: ComposerDraft.SavedMessage, key: String, discard: Bool) {
        guard draftKey == key else { return }
        var next = draft
        guard !sendBusy, editor.markedTextRange == nil, ComposerDrafts.readIfValid(key) == draft,
              next.takeSavedMessage(item, discard: discard, current: current) else {
            error(String(localized: "The chat changed. Select the message again."))
            return
        }
        guard ComposerDrafts.commit([key: next]) else { return }
        draft = next
        if discard {
            updateSend()
            ComposerDrafts.removeUnused(item.message.attachments)
        } else {
            showSwitchedDraft()
        }
    }

    private func cancelEdit() {
        guard let edit = draft.edit, !savingEdit, !importing else { return }
        guard edit.changed(draft) else { finishEdit(); return }
        let alert = paneConfirmation(title: String(localized: "Discard changes to the queued message?"), cancel: String(localized: "Keep editing"))
        alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
            if self?.draft.edit?.runID == edit.runID { self?.finishEdit() }
        })
        present(alert, animated: true)
    }

    private func finishEdit(keepChanges: Bool = false, focusEditor: Bool = true) {
        guard let target, draft.edit != nil, var original = ComposerDrafts.readIfValid(target.id) else { return }
        let editedFiles = draft.attachments
        if keepChanges {
            original.savedMessages = [.init(draft)] + (original.savedMessages ?? [])
        }
        guard ComposerDrafts.commit([target.id: original, target.id + "/edit": .init()]) else { return }
        draft = original
        showSwitchedDraft(focusEditor: focusEditor)
        if keepChanges { UIAccessibility.post(notification: .announcement, argument: savedDraft.configuration?.title) }
        else { ComposerDrafts.removeUnused(editedFiles) }
    }

    private func validateEditConnection(_ subscription: RPCSubscription) -> Bool {
        guard enabled, subscription == activeSubscription, catalogReady, catalog?.synchronizedSocketID == subscription.socketID else {
            error(RPCSubscription.changed.localizedDescription)
            return false
        }
        guard catalog?.supportsQueuePreconditions == true else {
            finishEdit(keepChanges: true, focusEditor: false)
            error(String(localized: "Update the host to change queued messages."))
            return false
        }
        return true
    }

    private func saveEdit() {
        guard let target, let threadID, let edit = draft.edit else { return }
        guard isCurrent(edit) else { recoverFinishedEdit(); return }
        guard edit.changed(draft) else { finishEdit(); return }
        guard let subscription = activeSubscription, validateEditConnection(subscription) else { return }
        savingEdit = true
        error(nil)
        editor.isEditable = false
        add.isEnabled = false
        models.isEnabled = false
        updateSend()
        Task {
            defer {
                savingEdit = false
                editor.isEditable = true
                add.isEnabled = true
                renderControls()
                recoverFinishedEdit()
            }
            do {
                let wire = draft.message.wire
                var text = wire.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if let command = SlashInput(text), let provider, let cwd {
                    guard !ComposerCommands.reserved.contains(command.name) else {
                        throw ComposerProblem("Run this command outside the queued message.")
                    }
                    let commands = await workspaceCommands.load(provider: provider, cwd: cwd, rpc: target.rpc)
                    text = commands.expandingSkill(in: text)
                }
                guard text.utf16.count <= ComposerDraft.maxInputLength else { throw ComposerProblem("Messages can contain up to 120,000 characters.") }
                if let problem = draftProblem { throw RPCError(problem) }
                let uploads = try await ComposerAttachment.upload(draft.attachments, rpc: target.rpc)
                func discardUploads() async {
                    for file in uploads {
                        _ = try? await target.rpc.call("attachments.delete", ["attachmentId": file["id"]], whileActive: subscription)
                    }
                }
                let payload: JSON
                do {
                    let context = try draft.message.uploadedContext(uploads, keeping: edit.files)
                    payload = try edit.command(threadID: threadID, text: text, choice: draft.choice, uploads: uploads,
                                               references: context)
                } catch {
                    await discardUploads()
                    throw error
                }
                let problem = draftProblem
                guard self.target?.id == target.id, draft.edit == edit, validateEditConnection(subscription),
                      isCurrent(edit), problem == nil,
                      validateReferences(in: (text, payload["context"])) else {
                    await discardUploads()
                    if let problem { throw RPCError(problem) }
                    return
                }
                do {
                    _ = try await target.rpc.call("orchestration.dispatchCommand", payload, whileActive: subscription)
                    if self.target?.id == target.id, draft.edit == edit { finishEdit() }
                } catch let failure as RPCError where failure.detail["rejected"] == true {
                    if self.target?.id == target.id, draft.edit == edit { finishEdit(keepChanges: true, focusEditor: false) }
                    await discardUploads()
                }
            } catch {
                self.error(error.localizedDescription)
            }
        }
    }
}
