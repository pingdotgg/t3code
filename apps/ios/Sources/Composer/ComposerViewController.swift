import UIKit

final class ComposerViewController: UIViewController, UITextViewDelegate {
    var onSubmit: ((DraftSubmission) async throws -> Void)?
    var onSideChat: ((ComposerSubmission) async throws -> Void)?
    var onOpenAttachment: ((JSON, [JSON]) -> Void)?
    var draftPreview: ComposerPreview?
    var onUsage: (() -> Void)?
    var onChanges: (() -> Void)?
    var toolMenu: (() -> [UIMenuElement])?
    var canReviewChanges = false { didSet { if oldValue != canReviewChanges { fitTools() } } }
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
    var onInterrupt: (() async throws -> Void)?
    var cwd: String? { didSet { if oldValue != cwd { suggest(force: true) } } }
    var selection: ChatSelection? { draft.choice ?? current ?? catalog?.defaultSelection }
    var selectedWorkspace: JSON? {
        get { draft.workspace }
        set {
            draft.workspace = newValue
            save()
            persist()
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

    private var target: (id: String, rpc: RPCClient, baseURL: URL)?
    // An import can span a new thread's first send, which changes its storage key.
    private var draftIdentity = UUID()
    private var draft = ComposerDraft()
    private var current: ChatSelection?
    private var catalog: ProviderCatalog?
    private var provider: ChatProvider? { catalog?.providers.first { $0.id == selection?.instanceId } }
    private var model: ChatModel? { provider?.models.first { $0.id == selection?.model } }
    private var running = false
    private var enabled = false
    private var preferences = ChatInputPreferences.current
    private var redirectingApproval = false
    private var supportsSteer = false
    private var sendSymbol: String?
    private var lastUpload: (files: [ComposerAttachment], values: [JSON], date: Date)?
    private var sending: Set<String> = []
    private var promoted: [String: String] = [:]
    private var queuedIDs: Set<String>?
    private var savingEdit = false
    private var stopping = false
    private var pendingPastes: Set<String> = []
    private var importing: Bool { picker.isBusy || !pendingPastes.isEmpty }
    private var search: Task<Void, Never>?
    private var activeTrigger: ComposerTrigger?
    private let workspaceCommands = WorkspaceCommands()
    private let freshNotice = UIButton(type: .system)
    private let editNotice = UIButton(type: .system)
    private let existingFiles = ComposerStrip()
    private let rewindNotice = UILabel()
    private let picker = AttachmentPicker()
    private let editor = ComposerEditor()
    private let row = UIStackView()
    private var compact: Bool { row.axis == .horizontal }
    private var fittedWidth: CGFloat = 0
    private let toolbar = ComposerToolbar()
    var tools: UIStackView { toolbar }
    private let spacer = UIView()
    private let machine = UILabel()
    private lazy var machineWidth = machine.widthAnchor.constraint(lessThanOrEqualToConstant: 104)
    private let files = ComposerStrip()
    private let suggestions = ComposerStrip()
    private let notice = UILabel()
    private let add = UIButton(type: .system)
    private let models = UIButton(type: .system)
    private let options = UIButton(type: .system)
    private let changes = UIButton(type: .system)
    private let mode = UIButton(type: .system)
    private let stop = UIButton(type: .system)
    private let send = UIButton(type: .system)

    static func removeDrafts(environmentID: String) {
        for composer in live.allObjects where composer.target?.id.hasPrefix(environmentID + "/") == true {
            composer.target = nil
            composer.draftIdentity = UUID()
        }
        ComposerDrafts.remove(environmentID: environmentID)
        ComposerModelKey.forget(in: environmentID)
    }

    private static let live = NSHashTable<ComposerViewController>.weakObjects()
    static var openDraftIDs: Set<String> { Set(live.allObjects.compactMap { $0.target?.id }) }

    func configure(draftID: String, rpc: RPCClient, baseURL: URL) {
        Self.live.add(self)
        let changed = target?.id != draftID
        target = (draftID, rpc, baseURL)
        guard changed else { return }
        draftIdentity = UUID()
        loadViewIfNeeded()
        current = nil
        catalog = nil
        running = false
        redirectingApproval = false
        supportsSteer = false
        enabled = false
        stopping = false
        lastUpload = nil
        workspaceCommands.invalidate()
        queuedIDs = nil
        let edit = ComposerDrafts.read(draftID + "/edit")
        draft = edit.edit == nil ? ComposerDrafts.read(draftID) : edit
        editor.text = draft.text
        editor.selectedRange = NSRange(location: draft.text.utf16.count, length: 0)
        editor.undoManager?.removeAllActions(withTarget: editor)
        error(draft.pendingSend == nil ? nil : String(localized: "Send was not confirmed. Tap Send to check and retry."))
        bindPicker()
        renderFiles()
        renderControls()
        suggest(force: true)
    }

    func promoteDraft(to draftID: String) {
        guard let oldID = target?.id, oldID != draftID else { return }
        target?.id = draftID
        if sending.contains(oldID) {
            promoted[oldID] = draftID
            sending.insert(draftID)
        }
        // The user may already have opened the new thread after losing the launch reply.
        var destination = ComposerDrafts.read(draftID)
        destination.text = [destination.text, draft.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
        destination.attachments += draft.attachments
        destination.choice = destination.choice ?? draft.choice
        destination.freshContext = destination.freshContext ?? draft.freshContext
        draft = destination
        ComposerDrafts.save(.init(), for: oldID)
        save()
        persist()
        editor.text = draft.text
        renderFiles()
        renderControls()
    }

    func beginSend(_ message: DraftMessage, threadID: String?, workspace: JSON?) throws -> PendingSend {
        guard let target else { throw WorkspaceError.unavailable }
        guard ComposerDrafts.read(target.id) == draft else { throw CancellationError() }
        if let previous = draft.pendingSend, previous.message == message, previous.workspace == workspace,
           threadID == nil || threadID == previous.threadID {
            return previous
        }
        let pending = PendingSend(threadID: threadID ?? UUID().uuidString, workspace: workspace, message: message)
        draft.workspace = workspace
        draft.pendingSend = pending
        ComposerDrafts.save(draft, for: target.id)
        // The server can commit before the normal draft debounce fires.
        persist()
        return pending
    }

    func acknowledge(_ submitted: DraftMessage, clearPending: Bool = true) throws {
        guard let target else { throw CancellationError() }
        let latest = ComposerDrafts.read(target.id)
        guard latest.pendingSend?.messageID == draft.pendingSend?.messageID else { throw CancellationError() }
        draft = latest
        draft.acknowledge(submitted)
        if clearPending { draft.pendingSend = nil }
        save()
        persist()
        submitted.attachments.forEach { $0.remove() }
        if editor.text != draft.text {
            let caret = editor.selectedRange
            editor.text = draft.text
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
        let uploads = try await ComposerAttachment.upload(files, rpc: target.rpc, baseURL: target.baseURL)
        lastUpload = (files, uploads, Date())
        return uploads
    }

    private func bindPicker() {
        picker.onPick = { [weak self, draftIdentity] result in
            guard let self, self.draftIdentity == draftIdentity else {
                try? result.get().remove()
                return
            }
            do { try self.attach(result.get()) }
            catch { self.error(error.localizedDescription) }
        }
    }

    private func attach(_ file: ComposerAttachment) throws {
        do {
            try ComposerAttachment.validate(draft.attachments + [file], existing: draft.edit?.files ?? [])
        } catch { file.remove(); throw error }
        draft.attachments.append(file)
        save()
        renderFiles()
        updateSend()
    }

    private func importsChanged() {
        recoverFinishedEdit()
        updateSend()
    }

    private func pasteText(_ text: String) -> Bool {
        guard target != nil, !isRewinding, !savingEdit else { return false }
        let identity = draftIdentity
        let selection = editor.selectedRange
        let original = draft.text
        do {
            guard let name = try draft.pastedFileName(text, replacing: selection, maxBytes: catalog?.maxFileUploadBytes,
                                                     pending: pendingPastes) else { return false }
            pendingPastes.insert(name)
            updateSend()
            Task {
                defer { pendingPastes.remove(name); importsChanged() }
                do {
                    let file = try await Task.detached(priority: .userInitiated) {
                        try ComposerAttachment.paste(text, name: name)
                    }.value
                    guard draftIdentity == identity else { file.remove(); return }
                    try attach(file)
                    // Only replace a selection that still belongs to this paste.
                    if selection.length > 0, draft.text == original, editor.selectedRange == selection,
                       let range = editor.selectedTextRange {
                        editor.replace(range, withText: "")
                        if draft.text != editor.text { textViewDidChange(editor) }
                    }
                } catch {
                    if draftIdentity == identity { self.error(error.localizedDescription) }
                }
            }
        } catch { self.error(error.localizedDescription) }
        return true
    }

    func update(catalog: ProviderCatalog?, selection: ChatSelection?, isRunning: Bool, canSend: Bool,
                supportsSteer: Bool? = nil, redirectingApproval: Bool = false) {
        let steer = supportsSteer == true
        guard self.catalog != catalog || current != selection || running != isRunning || enabled != canSend ||
                self.supportsSteer != steer || self.redirectingApproval != redirectingApproval else { return }
        self.redirectingApproval = redirectingApproval
        self.supportsSteer = steer
        self.catalog = catalog
        current = selection
        running = isRunning
        enabled = canSend
        if draft.edit == nil, draft.choice != nil, draft.choice == selection { draft.choice = nil; save() }
        if isViewLoaded {
            renderControls()
            suggest(force: true)
        }
    }

    var hasFocus: Bool { editor.isFirstResponder }
    func focus() { editor.becomeFirstResponder() }

    func insertQuote(_ text: String) {
        guard !isRewinding, !savingEdit, !text.isEmpty else { return }
        focus()
        do { insert(try draft.quoteInsertion(text, replacing: editor.selectedRange)) }
        catch { self.error(error.localizedDescription) }
    }

    func insert(_ text: String) {
        guard !savingEdit else { return }
        focus()
        let range = editor.selectedRange
        if editor.isFirstResponder {
            editor.insertText(text)
        } else {
            editor.text = (editor.text as NSString).replacingCharacters(in: range, with: text)
            editor.selectedRange = NSRange(location: range.location + text.utf16.count, length: 0)
        }
        if draft.text != editor.text { textViewDidChange(editor) }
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
        guard ComposerDrafts.read(target.id) == draft else { throw WorkspaceError.unavailable }
        guard draft.pendingSend == nil else {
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
        draft = merged
        showDraft(focusEditor: false)
        persist()
    }

    private func showDraft(focusEditor: Bool = true) {
        save()
        editor.text = draft.text
        editor.selectedRange = NSRange(location: draft.text.utf16.count, length: 0)
        renderFiles()
        renderControls()
        if focusEditor { focus() }
        suggest(force: true)
    }

    func validateRestore(_ attachments: [ComposerAttachment]) throws {
        guard draft.edit == nil else { throw ComposerProblem("Finish editing the queued message first.") }
        guard !importing, sending.isEmpty else { throw ComposerProblem("Wait for the current message or file import to finish.") }
        try ComposerAttachment.validate(draft.attachments + attachments)
    }

    func restoreMessage(_ text: String, attachments: [ComposerAttachment]) {
        draft.attachments = attachments + draft.attachments
        editor.text = [text, draft.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
        editor.selectedRange = NSRange(location: text.utf16.count, length: 0)
        textViewDidChange(editor)
        renderFiles()
        focus()
    }

    func setInteractionMode(_ mode: String) {
        choose { $0.interactionMode = mode }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        editor.delegate = self
        editor.completions = suggestions
        editor.submit = { [weak self] alternate in
            guard let self else { return }
            submit(alternate ? followUp?.alternate : nil, fromKeyboard: true)
        }
        editor.dismissCompletions = { [weak self] in
            self?.search?.cancel()
            self?.suggestions.show([])
        }
        editor.pasteImages = { [weak self] providers in
            guard let self, !isRewinding else { return }
            picker.importImages(providers)
        }
        editor.pasteText = { [weak self] text in self?.pasteText(text) ?? false }
        picker.onBusy = { [weak self] _ in self?.importsChanged() }
        notice.numberOfLines = 3
        notice.font = .preferredFont(forTextStyle: .footnote)
        notice.adjustsFontForContentSizeCategory = true
        notice.textColor = .systemRed
        notice.isHidden = true
        notice.isUserInteractionEnabled = true
        notice.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(clearError)))

        for button in [add, models, options, changes, mode, stop, send] {
            button.tintColor = .label
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            let width = button === models || button === options
                ? button.widthAnchor.constraint(greaterThanOrEqualToConstant: 44)
                : button.widthAnchor.constraint(equalToConstant: 44)
            width.priority = .init(999)
            width.isActive = true
        }
        models.contentHorizontalAlignment = .leading
        models.clipsToBounds = true
        options.clipsToBounds = true
        models.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        options.setContentCompressionResistancePriority(.defaultLow + 1, for: .horizontal)
        options.widthAnchor.constraint(lessThanOrEqualToConstant: 92).isActive = true
        add.setImage(UIImage(systemName: "plus"), for: .normal)
        add.showsMenuAsPrimaryAction = true
        models.addAction(UIAction { [weak self] _ in self?.showModels() }, for: .touchUpInside)
        options.showsMenuAsPrimaryAction = true
        mode.showsMenuAsPrimaryAction = true
        mode.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.modeItems() ?? [])
        }])
        stop.accessibilityLabel = String(localized: "Stop turn")
        stop.setImage(UIImage(systemName: "stop.circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 28)), for: .normal)
        stop.addAction(UIAction { [weak self] _ in self?.interrupt() }, for: .touchUpInside)
        send.accessibilityIdentifier = "composer.send"
        send.addAction(UIAction { [weak self] _ in self?.submit() }, for: .touchUpInside)

        changes.setImage(UIImage(systemName: "plus.forwardslash.minus"), for: .normal)
        changes.accessibilityLabel = String(localized: "Uncommitted changes")
        changes.accessibilityIdentifier = "chat.changes"
        changes.accessibilityHint = String(localized: "Touch and hold for workspace tools.")
        changes.addAction(UIAction { [weak self] _ in self?.onChanges?() }, for: .touchUpInside)
        changes.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.toolMenu?() ?? [])
        }])
        machine.accessibilityIdentifier = "composer.destination"
        machine.isAccessibilityElement = false
        machine.textColor = .label
        machine.font = .preferredFont(forTextStyle: .subheadline)
        machine.adjustsFontForContentSizeCategory = true
        machine.lineBreakMode = .byTruncatingMiddle
        machineWidth.isActive = true
        [add, models, options, spacer, changes, mode, stop, machine, send].forEach(tools.addArrangedSubview)
        toolbar.fit = { [weak self] in self?.fitTools() }
        tools.isLayoutMarginsRelativeArrangement = true
        tools.directionalLayoutMargins = .init(top: 0, leading: 2, bottom: 3, trailing: 3)
        row.axis = .vertical
        row.addArrangedSubview(editor)
        row.addArrangedSubview(tools)
        let surface = UIStackView(arrangedSubviews: [existingFiles, files, row])
        surface.axis = .vertical
        surface.backgroundColor = UIColor(white: 0.10, alpha: 1)
        surface.layer.cornerRadius = 23
        surface.layer.cornerCurve = .continuous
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
        let column = UIStackView(arrangedSubviews: [notice, rewindNotice, freshNotice, editNotice, suggestions, surface])
        column.axis = .vertical
        column.spacing = 4
        column.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(column)
        let bottom = column.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -6)
        bottom.priority = .init(999)
        NSLayoutConstraint.activate([
            column.topAnchor.constraint(equalTo: view.topAnchor, constant: 4),
            bottom,
            column.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 10),
            column.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -10),
        ])
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.editor.invalidateIntrinsicContentSize()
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

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let height = view.window?.bounds.height ?? .infinity
        // Keep the toolbar in place while the keyboard animates. Only the window
        // height decides whether the editor and tools share a row.
        editor.maximumHeight = min(shortViewport ? 88 : 164, height * 0.19)
        let singleRow = height < 520
        guard singleRow != compact || view.bounds.width != fittedWidth else { return }
        fittedWidth = view.bounds.width
        row.axis = singleRow ? .horizontal : .vertical
        row.alignment = singleRow ? .bottom : .fill
        fitTools()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        persist()
    }

    @objc private func persist() { ComposerDrafts.persist() }

    private func save() {
        if let target { ComposerDrafts.save(draft, for: target.id + (draft.edit == nil ? "" : "/edit")) }
    }

    @objc private func clearError() { error(nil) }

    private func error(_ message: String?) {
        notice.text = message
        notice.isHidden = message == nil
        if let message { UIAccessibility.post(notification: .announcement, argument: message) }
    }

    func textViewDidChange(_ textView: UITextView) {
        draft.text = editor.text
        save()
        updateSend()
        suggest()
    }

    func textViewDidChangeSelection(_ textView: UITextView) { suggest() }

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
                guard let self, !savingEdit else { return }
                if let edit = draft.edit {
                    let revised = edit.removingReferences(to: file, from: draft.text)
                    if revised != draft.text {
                        editor.text = revised
                        draft.text = revised
                    }
                }
                draft.edit?.files.removeAll { $0["id"] == file["id"] }
                save()
                renderFiles()
                updateSend()
            }
        })
        files.show(draft.attachments, open: { [weak self] in self?.preview($0) }) { [weak self] file in
            guard let self, let id = target?.id, !sending.contains(id), !savingEdit else { return }
            draft.attachments.removeAll { $0.id == file.id }
            save()
            file.remove()
            renderFiles()
            updateSend()
        }
    }

    private func preview(_ file: ComposerAttachment) {
        let attachments = draft.attachments
        guard attachments.contains(file), presentedViewController == nil else { return }
        Task {
            do {
                let preview = try await Task.detached(priority: .userInitiated) {
                    try ComposerPreview(file: file, attachments: attachments)
                }.value
                guard draft.attachments.contains(file), presentedViewController == nil, view.window != nil else { return }
                presentPreview(preview)
            } catch {
                if draft.attachments.contains(file) { self.error(error.localizedDescription) }
            }
        }
    }

    private func choose(_ change: (inout ChatSelection) -> Void) {
        guard var value = selection else { return }
        change(&value)
        draft.choice = value
        save()
        renderControls()
        suggest(force: true)
    }

    private var environmentID: String { target?.id.components(separatedBy: "/").first ?? "" }

    @objc private func showModels() {
        guard let catalog, let target, !savingEdit, presentedViewController == nil else { return }
        let list = ModelPickerController(catalog: catalog, selection: selection, environment: environmentID, rpc: target.rpc)
        list.onSelect = { [weak self, environmentID] provider, model in
            ComposerModelKey(provider.id, model.id).remember(in: environmentID)
            self?.choose { choice in
                if choice.model != model.id || choice.instanceId != provider.id { choice.options = [:] }
                choice.instanceId = provider.id
                choice.model = model.id
                if !provider.runtimeModes.contains(choice.runtimeMode) {
                    choice.runtimeMode = provider.runtimeModes.first ?? "approval-required"
                }
                if !provider.supportsPlan { choice.interactionMode = "default" }
            }
        }
        let nav = UINavigationController(rootViewController: list)
        nav.sheetPresentationController?.detents = [.medium(), .large()]
        nav.sheetPresentationController?.prefersGrabberVisible = true
        present(nav, animated: true)
    }

    private func renderControls() {
        let choice = selection
        let name = model?.name ?? choice?.model ?? String(localized: "Model")
        models.configuration = label(name, chevron: true)
        models.accessibilityLabel = String(localized: "Model, \(name)")
        models.isEnabled = catalog?.providers.isEmpty == false
        let settings = model?.options ?? []
        options.menu = nil
        if !settings.isEmpty {
            let option = settings.first { $0.id.localizedCaseInsensitiveContains("effort") } ?? settings[0]
            let value = choice?.options[option.id] ?? option.defaultValue
            let title = option.choices.first { $0.value == value }?.name ?? option.name
            options.configuration = label(title, chevron: false)
            options.accessibilityLabel = String(localized: "Model options, \(title)")
            options.menu = UIMenu(children: settings.map { option in
                let value = choice?.options[option.id] ?? option.defaultValue
                let items = option.choices.map { item in
                    UIAction(title: item.name, state: item.value == value ? .on : .off) { [weak self] _ in
                        self?.choose { $0.options[option.id] = item.value }
                    }
                }
                return UIMenu(title: option.name, options: settings.count == 1 ? .displayInline : [], children: items)
            })
        }
        let plan = choice?.interactionMode == "plan"
        let access = choice?.runtimeMode ?? ""
        mode.setImage(UIImage(systemName: plan ? "list.clipboard.fill" : access == "full-access" ? "lock.open" : "slider.horizontal.3"), for: .normal)
        mode.tintColor = plan ? .systemBlue : .label
        mode.accessibilityLabel = String(localized: "Mode and permissions")
        mode.accessibilityValue = [plan ? String(localized: "Plan") : nil, accessLabel(access)].compactMap { $0 }.joined(separator: ", ")
        mode.isEnabled = (choice != nil || models.isEnabled) && !savingEdit
        stop.isHidden = !running || draft.edit != nil
        stop.isEnabled = enabled && !stopping
        editor.placeholder.text = running ? String(localized: "Follow up…") : plan ? String(localized: "What should we plan?") : String(localized: "Message…")
        machine.text = destination
        machine.isHidden = destination == nil
        editor.accessibilityLabel = destination.map { String(localized: "Message \($0)…") } ?? String(localized: "Message")
        add.menu = UIMenu(title: destination ?? "", children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.addItems() ?? [])
        }])
        fitTools()
        let followUp = self.followUp
        let offersChoice = followUp != nil && supportsSteer
        editor.submitTitle = draft.edit != nil ? String(localized: "Update queued message") : followUp?.title ?? String(localized: "Send")
        editor.alternateTitle = offersChoice ? followUp?.alternate.title : nil
        send.accessibilityLabel = editor.submitTitle
        send.accessibilityValue = destination
        send.accessibilityHint = offersChoice ? String(localized: "Touch and hold for other delivery options.") : nil
        send.menu = offersChoice ? UIMenu(children: ComposerFollowUp.allCases.map { action in
            UIAction(title: action.title, image: UIImage(systemName: action.symbol),
                     state: action == followUp ? .on : .off) { [weak self] _ in self?.submit(action) }
        }) : nil
        updateSend()
    }

    private func label(_ text: String, chevron: Bool) -> UIButton.Configuration {
        var config = UIButton.Configuration.plain()
        config.title = text
        config.titleLineBreakMode = .byTruncatingTail
        config.baseForegroundColor = chevron ? .label : .secondaryLabel
        config.contentInsets = .init(top: 0, leading: 3, bottom: 0, trailing: 3)
        config.titleTextAttributesTransformer = .init { incoming in
            var result = incoming
            result.font = .preferredFont(forTextStyle: .subheadline)
            return result
        }
        if chevron {
            config.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10, weight: .semibold))
            config.imagePlacement = .trailing
            config.imagePadding = 5
        }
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

    private func fitTools() {
        guard isViewLoaded, let first = tools.arrangedSubviews.first else { return }
        // The timeline inserts Jump before Attach. Keep its appearance from covering
        // the editor or changing the height of a chat the user is reading.
        let jump = first !== add && !first.isHidden
        var room = view.bounds.width - 25 - 88 // margins, Attach and Send
        if jump { room -= 44 }
        if !stop.isHidden { room -= 44 }
        if compact { room -= 104 }
        let label = destination == nil ? 0 : min(104, ceil(machine.intrinsicContentSize.width))
        let roomForButton = 44 + min(label, 56)
        let showChanges = canReviewChanges && room >= roomForButton
        if showChanges { room -= 44 }
        let showMode = room >= roomForButton
        if showMode { room -= 44 }
        let limit = min(104, max(44, room))
        if machineWidth.constant != limit { machineWidth.constant = limit }
        room -= min(limit, label)
        let showModel = !compact && room >= 82
        let showOptions = showModel && options.menu != nil && room >= 176
        let needsMode = draft.edit == nil || !showModel || (!showOptions && options.menu != nil)
        func show(_ control: UIView, _ visible: Bool) {
            if control.isHidden == visible { control.isHidden = !visible }
        }
        show(changes, showChanges)
        show(mode, needsMode && showMode)
        show(models, showModel)
        show(options, showOptions)
        show(spacer, !compact && !showModel)
        let labelText = [String(localized: "Attach"), canReviewChanges && !showChanges ? changes.accessibilityLabel : nil,
                         needsMode && !showMode ? mode.accessibilityLabel : nil].compactMap { $0 }.joined(separator: ", ")
        if add.accessibilityLabel != labelText { add.accessibilityLabel = labelText }
    }

    private func addItems() -> [UIMenuElement] {
        var items: [UIMenuElement] = [
            UIAction(title: String(localized: "Photos"), image: UIImage(systemName: "photo")) { [weak self] _ in
                if let self { picker.photos(from: self) }
            },
            UIAction(title: String(localized: "Files"), image: UIImage(systemName: "folder")) { [weak self] _ in
                if let self { picker.files(from: self) }
            },
        ]
        if canReviewChanges && changes.isHidden {
            items.append(UIAction(title: String(localized: "Uncommitted changes"), image: changes.currentImage) { [weak self] _ in
                self?.onChanges?()
            })
            if let tools = toolMenu?(), !tools.isEmpty {
                items.append(UIMenu(title: String(localized: "Workspace tools"), children: tools))
            }
        }
        if mode.isHidden && mode.isEnabled { items += modeItems() }
        return items
    }

    private func modeItems() -> [UIMenuElement] {
        var sections: [UIMenuElement] = []
        if models.isHidden {
            sections.append(UIAction(title: model?.name ?? selection?.model ?? String(localized: "Model"),
                                     image: UIImage(systemName: "cpu")) { [weak self] _ in self?.showModels() })
        }
        if options.isHidden, let optionsMenu = options.menu {
            sections.append(UIMenu(title: String(localized: "Model options"), children: optionsMenu.children))
        }
        if draft.edit != nil { return sections }
        if provider?.supportsPlan == true {
            let plan = selection?.interactionMode == "plan"
            sections.append(UIAction(title: String(localized: "Plan mode"), image: UIImage(systemName: "list.clipboard"),
                                     state: plan ? .on : .off) { [weak self] _ in
                self?.setInteractionMode(plan ? "default" : "plan")
            })
        }
        let permissions = (provider?.runtimeModes ?? []).map { value in
            UIAction(title: accessLabel(value), state: selection?.runtimeMode == value ? .on : .off) { [weak self] _ in
                self?.choose { $0.runtimeMode = value }
            }
        }
        sections.append(UIMenu(title: String(localized: "Permissions"), options: .displayInline, children: permissions))
        if supportsSteer {
            let actions = ComposerFollowUp.allCases.map { action in
                UIAction(title: action.title, state: preferences.followUp == action ? .on : .off) { _ in
                    ChatInputPreferences.current.followUp = action
                }
            }
            sections.append(UIMenu(title: String(localized: "Default follow-up"), options: .displayInline, children: actions))
        }
        return sections
    }

    private var followUp: ComposerFollowUp? {
        preferences.action(running: running && draft.edit == nil, supportsSteer: supportsSteer,
                           redirectingApproval: redirectingApproval)
    }

    private func updateSend() {
        let editing = draft.edit != nil
        editNotice.isHidden = !editing
        editNotice.isEnabled = !savingEdit && !importing
        freshNotice.isHidden = draft.freshContext != true
        editor.placeholder.isHidden = !editor.text.isEmpty
        let busy = isRewinding || savingEdit || importing || target.map { sending.contains($0.id) } == true
        let ready = enabled && (editing || selection != nil) && !busy && draft.hasContent
        let symbol = busy ? "ellipsis" : editing ? "checkmark" : followUp?.symbol ?? "arrow.up"
        if sendSymbol != symbol {
            sendSymbol = symbol
            var config = UIButton.Configuration.filled()
            config.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 16, weight: .bold))
            config.baseForegroundColor = .black
            config.baseBackgroundColor = .white
            config.cornerStyle = .capsule
            config.background.backgroundInsets = .init(top: 5, leading: 5, bottom: 5, trailing: 5)
            send.configuration = config
        }
        send.isEnabled = ready
    }

    private func prepareText() -> (text: String, side: Bool)? {
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let command = SlashInput(text) else { return (text, false) }
        if command.name == "feedback" && provider?.machineCommands["driver"].string == "codex" {
            error(String(localized: "Submit Codex feedback on desktop."))
            return nil
        }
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
        editor.text = command.arguments
        textViewDidChange(editor)
        runLocal(command.name)
        guard ["plan", "default"].contains(command.name), draft.hasContent else { return nil }
        return (command.arguments, false)
    }

    private func submit(_ intent: ComposerFollowUp? = nil, fromKeyboard: Bool = false) {
        guard send.isEnabled else { return }
        if draft.edit != nil { saveEdit(); return }
        guard let target, let prepared = prepareText(), let selection else { return }
        let side = prepared.side
        var text = prepared.text
        var submitted = draft
        if side || redirectingApproval { submitted.freshContext = nil }
        let provider = provider
        let cwd = cwd
        let delivery = preferences.action(running: running && !side, supportsSteer: supportsSteer,
                                          redirectingApproval: redirectingApproval, override: intent)?.delivery ?? .auto
        guard text.utf16.count <= ComposerDraft.maxInputLength else { error(String(localized: "Messages can contain up to 120,000 characters.")); return }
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
                    guard let onSideChat else { throw WorkspaceError.unavailable }
                    let uploads = try await upload(submitted.attachments)
                    try await onSideChat(ComposerSubmission(text: text, attachments: uploads, selection: selection))
                    try acknowledge(submitted.message, clearPending: false)
                } else {
                    guard let onSubmit else { throw WorkspaceError.unavailable }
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

    private func interrupt() {
        guard running, stop.isEnabled, let onInterrupt else { return }
        let id = target?.id
        stopping = true
        stop.isEnabled = false
        Task {
            do { try await onInterrupt() }
            catch { if target?.id == id { self.error(error.localizedDescription) } }
            if target?.id == id { stopping = false; stop.isEnabled = enabled }
        }
    }

    override var keyCommands: [UIKeyCommand]? {
        var commands = [UIKeyCommand(title: String(localized: "Select model"), action: #selector(showModels), input: "m", modifierFlags: [.command, .shift])]
        if running && draft.edit == nil {
            commands.append(UIKeyCommand(title: String(localized: "Stop turn"), action: #selector(stopFromKeyboard), input: ".", modifierFlags: .command))
        }
        return commands
    }

    @objc private func stopFromKeyboard() { interrupt() }
}

private final class ComposerToolbar: UIStackView {
    var fit: (() -> Void)?
    private weak var leadingItem: UIView?

    override func layoutSubviews() {
        super.layoutSubviews()
        let first = arrangedSubviews.first { !$0.isHidden }
        guard first !== leadingItem else { return }
        leadingItem = first
        fit?()
    }
}

private extension ComposerViewController {
    func suggest(force: Bool = false) {
        let next = editor.isFirstResponder && editor.markedTextRange == nil
            ? ComposerTrigger(text: editor.text, selection: editor.selectedRange) : nil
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
        } else if let cwd, let rpc = target?.rpc {
            suggestions.show([])
            search = Task { [weak self] in
                do {
                    try await Task.sleep(for: .milliseconds(120))
                    let result = try await rpc.call("projects.searchEntries", [
                        "cwd": .string(cwd), "query": .string(trigger.query), "limit": 12,
                    ])
                    guard !Task.isCancelled, let self else { return }
                    let entries = result["entries"].array ?? []
                    let files = entries.compactMap { entry -> UIButton? in
                        guard let path = entry["path"].string else { return nil }
                        let name = (path as NSString).lastPathComponent
                        let folder = (path as NSString).deletingLastPathComponent
                        let symbol = entry["kind"].string == "directory" ? "folder" : "doc"
                        return self.suggestion(name, detail: folder.isEmpty ? nil : folder, symbol: symbol) { [weak self] in
                            self?.replace(trigger, with: ComposerTrigger.link(path))
                        }
                    }
                    suggestions.show(files + modelMentions(trigger))
                } catch { return }
            }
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
                matches.append(suggestion(model.name, detail: provider.name, symbol: "cpu") { [weak self] in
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
                if item.kind == .local, item.name != "side", item.name != "btw" {
                    replace(trigger, with: "")
                    runLocal(item.name)
                } else {
                    replace(trigger, with: item.token + " ")
                }
            }
        })
    }

    func suggestion(_ text: String, detail: String? = nil, symbol: String? = nil, run: @escaping () -> Void) -> UIButton {
        let button = UIButton(type: .system)
        button.configuration = label(text, chevron: false)
        button.configuration?.titleLineBreakMode = .byTruncatingHead
        button.configuration?.baseForegroundColor = .label
        button.configuration?.contentInsets = .init(top: 1, leading: 8, bottom: 1, trailing: 8)
        if let detail {
            button.configuration?.subtitle = detail
            button.configuration?.subtitleLineBreakMode = symbol == "doc" || symbol == "folder" ? .byTruncatingHead : .byTruncatingTail
            button.configuration?.subtitleTextAttributesTransformer = .init { incoming in
                var result = incoming
                result.font = .preferredFont(forTextStyle: .caption1)
                result.foregroundColor = .secondaryLabel
                return result
            }
        }
        if let symbol {
            button.configuration?.image = UIImage(systemName: symbol)
            button.configuration?.imagePadding = 6
        }
        button.widthAnchor.constraint(lessThanOrEqualToConstant: 250).isActive = true
        button.addAction(UIAction { _ in run() }, for: .touchUpInside)
        return button
    }

    func replace(_ trigger: ComposerTrigger, with text: String) {
        guard ComposerTrigger(text: editor.text, selection: editor.selectedRange) == trigger,
              let replacement = trigger.replacement(in: editor.text, with: text) else { return }
        editor.selectedRange = replacement.range
        if let range = editor.selectedTextRange {
            editor.replace(range, withText: replacement.text)
            let offset = replacement.range.location + replacement.text.utf16.count
            let skipSeparator = text.hasSuffix(" ") && !replacement.text.hasSuffix(" ")
            editor.selectedRange = NSRange(location: offset + (skipSeparator ? 1 : 0), length: 0)
            if draft.text != editor.text { textViewDidChange(editor) }
        }
    }
}

extension ComposerViewController {
    func editQueued(run: JSON, item: JSON) {
        guard !isRewinding, !importing, sending.isEmpty, !savingEdit else { return }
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
                    editQueued(run: run, item: full)
                } catch { self.error(error.localizedDescription) }
            }
            return
        }
        let choice = item["followsThreadSelection"] == true || run["modelSelection"] == .null
            ? current
            : catalog?.selection(modelSelection: run["modelSelection"])
        guard let edit = QueuedEdit(run: run, item: item, selection: choice), queuedIDs?.contains(edit.runID) == true else {
            error(String(localized: "This queued message cannot be edited."))
            return
        }
        save()
        draft = ComposerDraft(text: edit.originalText, choice: choice, edit: edit)
        error(nil)
        showDraft()
    }

    func updateQueuedRuns(_ runs: [JSON]) {
        queuedIDs = Set(runs.compactMap { $0["id"].string })
        recoverFinishedEdit()
    }

    private func recoverFinishedEdit() {
        guard let edit = draft.edit, let queuedIDs, !queuedIDs.contains(edit.runID), !savingEdit, !importing else { return }
        let changed = edit.changed(draft)
        finishEdit(keepChanges: changed)
        if changed { error(String(localized: "The message left the queue. Your edits and new attachments are in the draft.")) }
    }

    private func cancelEdit() {
        guard let edit = draft.edit, !savingEdit, !importing else { return }
        guard edit.changed(draft) else { finishEdit(); return }
        let alert = UIAlertController(title: String(localized: "Discard changes to the queued message?"), message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Keep editing"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
            if self?.draft.edit?.runID == edit.runID { self?.finishEdit() }
        })
        present(alert, animated: true)
    }

    private func finishEdit(keepChanges: Bool = false) {
        guard let target, draft.edit != nil else { return }
        var original = ComposerDrafts.read(target.id)
        if keepChanges {
            if !original.hasContent && original.choice == nil { original.choice = draft.choice }
            original.text = [original.text, draft.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
            original.attachments += draft.attachments
        } else {
            draft.attachments.forEach { $0.remove() }
        }
        ComposerDrafts.save(.init(), for: target.id + "/edit")
        draft = original
        error(nil)
        showDraft()
    }

    private func saveEdit() {
        guard let target, let threadID, let edit = draft.edit, queuedIDs?.contains(edit.runID) == true else { return }
        guard edit.changed(draft) else { finishEdit(); return }
        savingEdit = true
        error(nil)
        editor.isEditable = false
        add.isEnabled = false
        models.isEnabled = false
        options.isEnabled = false
        updateSend()
        Task {
            defer {
                savingEdit = false
                editor.isEditable = true
                add.isEnabled = true
                options.isEnabled = true
                renderControls()
                recoverFinishedEdit()
            }
            do {
                var text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if let command = SlashInput(text), let provider, let cwd {
                    guard !ComposerCommands.reserved.contains(command.name) else {
                        throw ComposerProblem("Run this command outside the queued message.")
                    }
                    let commands = await workspaceCommands.load(provider: provider, cwd: cwd, rpc: target.rpc)
                    text = commands.expandingSkill(in: text)
                }
                guard text.utf16.count <= ComposerDraft.maxInputLength else { throw ComposerProblem("Messages can contain up to 120,000 characters.") }
                let uploads = try await ComposerAttachment.upload(draft.attachments, rpc: target.rpc, baseURL: target.baseURL)
                let payload = edit.command(threadID: threadID, text: text, choice: draft.choice, uploads: uploads)
                _ = try await target.rpc.call("orchestration.dispatchCommand", payload)
                finishEdit()
            } catch {
                self.error(error.localizedDescription)
            }
        }
    }
}
