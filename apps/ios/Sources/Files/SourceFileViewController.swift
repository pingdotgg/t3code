import UIKit

struct WorkspaceDocument {
    let text: String
    let editable: Bool
    let truncated: Bool
    private static let formattingLimit = 256 * 1024
    var canFormat: Bool { text.utf8.count <= Self.formattingLimit }

    init(_ json: JSON) throws {
        guard let text = json["contents"].string else { throw CocoaError(.fileReadCorruptFile) }
        self.text = text
        truncated = json["truncated"].bool != false
        editable = !truncated && json["readOnly"].bool != true
    }

    func canReplace(_ current: WorkspaceDocument) -> Bool {
        editable && current.editable && current.text.utf8.elementsEqual(text.utf8)
    }

    func range(ofLine number: Int) -> NSRange {
        let value = text as NSString
        var offset = 0
        for _ in 1..<max(1, number) {
            guard offset < value.length else { break }
            offset = NSMaxRange(value.lineRange(for: NSRange(location: offset, length: 0)))
        }
        let start = NSRange(location: offset, length: 0)
        return offset == value.length ? start : value.lineRange(for: start)
    }

    func writePayload(draft: FileEdits.Draft, cwd: String, path: String, latest: WorkspaceDocument) throws -> JSON {
        // Older servers ignore the digest. Keep the preflight check for those hosts.
        guard canReplace(latest), draft.matches(text) else { throw FileEditConflict() }
        return [
            "cwd": .string(cwd), "relativePath": .string(path), "contents": .string(draft.text),
            "expectedContentSha256": .string(draft.baseline),
        ]
    }

    @concurrent static func format(
        _ text: String, markdown: Bool, language: String, font: UIFont,
        sizes: ReadingSizes, category: UIContentSizeCategory, width: CGFloat
    ) async -> sending (NSAttributedString, [Int]) {
        if text.utf8.count > formattingLimit {
            return (NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: UIColor.label]), [])
        }
        if markdown {
            return (ChatMarkdown.render(text, category: category, width: width, sizes: sizes), [])
        }
        return (ChatCode.highlight(text, language: language, font: font), InlineSourceTextView.lines(in: text))
    }
}

struct FileEditConflict: Error {
    static func matches(_ error: Error) -> Bool {
        if error is Self { return true }
        guard let detail = (error as? RPCError)?.detail else { return false }
        return detail["_tag"] == "ProjectWriteFileError" && detail["failure"] == "content_changed"
    }
}

extension WorkspaceFiles {
    func read(_ path: String) async throws -> WorkspaceDocument {
        let result = try await rpc.call("projects.readFile", ["cwd": .string(cwd), "relativePath": .string(path)])
        return try WorkspaceDocument(result)
    }
}

final class SourceFileViewController: UIViewController, UITextViewDelegate {
    private let files: WorkspaceFiles
    private let path: String
    private let editKey: FileEdits.Key
    private var line: Int?
    private let text = InlineSourceTextView()
    private var resumeEdit: Bool
    private var focusOnReturn = false
    private var serverCopy = false
    private var document: WorkspaceDocument?
    private var hasRecovery = false
    private var renderedMarkdown = false
    private var width: CGFloat = 0
    private var request: Task<Void, Never>?
    private var render: Task<Void, Never>?

    private struct Edit {
        let original: WorkspaceDocument?
        var draft: FileEdits.Draft
        var changed: Bool { original.map { !$0.text.utf8.elementsEqual(draft.text.utf8) } ?? true }
    }

    private static let editors = NSHashTable<SourceFileViewController>.weakObjects()
    private var edit: Edit?
    private var writing: Task<Void, Never>?
    private var localFailure = false
    private var saving = false
    var editingFilePath: String? { edit == nil ? nil : path }

    private var ext: String { (path as NSString).pathExtension.lowercased() }
    private var isMarkdown: Bool { ["md", "markdown", "mdown"].contains(ext) }
    private var editable: WorkspaceDocument? {
        guard !serverCopy, document?.editable == true, !WorkspaceFiles.isAbsolute(path),
              files.environment.permissions.contains("filesystem:write") else { return nil }
        return document
    }

    init(files: WorkspaceFiles, path: String, line: Int?, resumeEdit: Bool = false) {
        self.resumeEdit = resumeEdit
        self.files = files
        self.path = path
        editKey = .init(environment: files.environment.id, cwd: files.cwd, path: path)
        self.line = line
        super.init(nibName: nil, bundle: nil)
        title = (path as NSString).lastPathComponent
        renderedMarkdown = isMarkdown && line == nil
        navigationItem.largeTitleDisplayMode = .never
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        request?.cancel()
        render?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        // The nested tool bar can change height during a fold or when Save clears a prompt.
        text.contentInsetAdjustmentBehavior = .never
        text.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(text)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            text.topAnchor.constraint(equalTo: safe.topAnchor),
            text.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            text.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            text.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
        text.isEditable = false
        text.delegate = self
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: SourceFileViewController, _) in
            self.updateFormatting()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFormatting),
                                               name: ReadingSizes.didChange, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(flushEdits),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        read()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if edit != nil { notifyEditorChanged() }
        if focusOnReturn, text.isEditable { text.becomeFirstResponder() }
        focusOnReturn = false
        resumeIfReady()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if edit != nil { notifyEditorChanged() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let available = floor(text.bounds.width - text.textContainerInset.left - text.textContainerInset.right - 10)
        if available > 0, width != available {
            width = available
            if renderedMarkdown, edit == nil { updateFormatting() }
        }
    }

    private func read(keepingPosition: Bool = false) {
        guard edit == nil else { return }
        request?.cancel()
        render?.cancel()
        document = nil
        navigationItem.pinnedTrailingGroup = nil
        navigationItem.titleMenuProvider = nil
        navigationItem.prompt = nil
        if !keepingPosition { text.attributedText = nil }
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        request = Task { [weak self, files, path, editKey] in
            let recovery = await FileEdits.shared.contains(editKey)
            guard !Task.isCancelled else { return }
            self?.hasRecovery = recovery && self?.serverCopy == false && !WorkspaceFiles.isAbsolute(path)
            do {
                let result = try await files.read(path)
                guard let self, !Task.isCancelled else { return }
                contentUnavailableConfiguration = nil
                document = result
                display()
            } catch {
                guard let self, !Task.isCancelled else { return }
                var message = UIContentUnavailableConfiguration.empty()
                message.image = UIImage(systemName: "doc")
                message.text = String(localized: "Couldn’t open as text")
                message.secondaryText = error.localizedDescription
                message.button.title = String(localized: "Open in File Viewer")
                message.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.preview() }
                message.secondaryButton.title = String(localized: "Try Again")
                message.secondaryButtonProperties.primaryAction = UIAction { [weak self] _ in self?.read() }
                contentUnavailableConfiguration = message
                text.attributedText = nil
                setFileAction(editButton)
            }
            self?.request = nil
            self?.resumeIfReady()
        }
    }

    private var editButton: UIBarButtonItem? {
        if hasRecovery {
            return UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Draft")) { [weak self] _ in self?.editFile() })
        }
        guard editable != nil else { return nil }
        return UIBarButtonItem(systemItem: .edit, primaryAction: UIAction { [weak self] _ in self?.editFile() })
    }

    private func preview() {
        AttachmentPreview.presentWorkspaceFile(path, files: files, from: self)
    }

    // The cover shares its navigation bar with the clock. Keep the primary
    // action visible and put secondary actions in the file title menu.
    private func setFileAction(_ action: UIBarButtonItem?) {
        navigationItem.pinnedTrailingGroup = action.map {
            UIBarButtonItemGroup(barButtonItems: [$0], representativeItem: nil)
        }
    }

    private func fileMenu(_ actions: [UIMenuElement]) -> UIMenu {
        if let close = navigationItem.leftBarButtonItem, close.isHidden, let action = close.primaryAction {
            return UIMenu(children: [action] + actions)
        }
        return UIMenu(children: actions)
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content, url.scheme == "t3-file" else { return defaultAction }
        let link = WorkspaceLink(url)
        guard !link.path.isEmpty else { return nil }
        let directory = (path as NSString).deletingLastPathComponent
        let target = WorkspaceFiles.isAbsolute(link.path) || directory.isEmpty ? link.path : directory + "/" + link.path
        return UIAction { [weak self] _ in
            guard let self else { return }
            self.files.open(path: target, line: link.line, from: self)
        }
    }

    private func display() {
        guard let document else { return }
        let open = UIAction(
            title: String(localized: "Open or Share File"), image: UIImage(systemName: "square.and.arrow.up")
        ) { [weak self] _ in
            self?.preview()
        }
        let find = UIAction(title: String(localized: "Find"), image: UIImage(systemName: "magnifyingglass")) {
            [weak self] _ in
            self?.text.findInteraction?.presentFindNavigator(showingReplace: false)
        }
        let refresh = UIAction(title: String(localized: "Reload"), image: UIImage(systemName: "arrow.clockwise")) {
            [weak self] _ in
            self?.read()
        }
        var actions = [find, open, refresh]
        if isMarkdown, document.canFormat {
            let toggle = UIAction(
                title: renderedMarkdown ? String(localized: "Show Source") : String(localized: "Show Preview"),
                image: UIImage(systemName: renderedMarkdown ? "chevron.left.forwardslash.chevron.right" : "eye")
            ) { [weak self] _ in
                self?.renderedMarkdown.toggle()
                self?.display()
            }
            actions.insert(toggle, at: 0)
        }
        navigationItem.titleMenuProvider = { [weak self] _ in self?.fileMenu(actions) }
        setFileAction(editButton)
        navigationItem.prompt = document.truncated ? String(localized: "Partial file. Open the full file from the menu.")
            : serverCopy ? String(localized: "Read only") : nil
        updateFormatting()
    }

    @objc private func updateFormatting() { format(delayed: false) }

    private func format(delayed: Bool) {
        guard let source = edit?.draft.text ?? document?.text else { return }
        render?.cancel()
        let category = traitCollection.preferredContentSizeCategory
        let sizes = ReadingSizes.current
        let font = sizes.codeFont(for: category, base: 14)
        let markdown = edit == nil && renderedMarkdown && document?.canFormat == true
        let available = max(1, width)
        let language = ext
        let target = line.flatMap { document?.range(ofLine: $0) }
        render = Task { [weak self] in
            if delayed { try? await Task.sleep(for: .milliseconds(150)) }
            guard !Task.isCancelled else { return }
            let (styled, starts) = await WorkspaceDocument.format(
                source, markdown: markdown, language: language, font: font,
                sizes: sizes, category: category, width: available)
            guard let self, !Task.isCancelled, text.markedTextRange == nil else { return }
            text.preservingReadingPosition {
                if self.edit == nil { self.text.attributedText = styled }
                else { self.text.applyCodeStyle(styled) }
                if styled.length == 0 { self.text.font = font }
                self.text.showLines(starts, font: font)
            }
            if let target, NSMaxRange(target) <= text.textStorage.length {
                line = nil
                text.selectedRange = target
                text.scrollRangeToVisible(target)
            }
        }
    }

    private func notifyEditorChanged() {
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: self)
    }

    private func resumeIfReady() {
        guard resumeEdit, request == nil, viewIfLoaded?.window != nil else { return }
        resumeEdit = false
        if hasRecovery { editFile() }
    }

    func resumeIfEditing(path: String, cwd: String) -> Bool {
        let key = FileEdits.Key(environment: files.environment.id, cwd: cwd, path: path)
        guard edit != nil, key.file == editKey.file else { return false }
        if text.isEditable, viewIfLoaded?.window != nil { text.becomeFirstResponder() }
        else { focusOnReturn = true }
        return true
    }

    private var otherEditor: SourceFileViewController? {
        Self.editors.allObjects.first {
            $0 !== self && $0.editKey.machine == editKey.machine && $0.editKey.file == editKey.file
        }
    }

    private func editFile() {
        performAction { [weak self] in
            guard let self, edit == nil else { return }
            // A hidden tool stack may still own this draft. Let its last write finish
            // before taking over, so two editors cannot overwrite the recovery copy.
            if let other = otherEditor {
                await other.writing?.value
                if other.edit != nil, other.viewIfLoaded?.window == nil, !other.saving, !other.localFailure, other.writing == nil {
                    other.leaveEditor()
                }
            }
            let recovered = try await FileEdits.shared.read(editKey)
            guard viewIfLoaded?.window != nil, presentedViewController == nil, edit == nil, request == nil,
                  recovered != nil || editable != nil else { return }
            guard otherEditor == nil else {
                throw RPCError(String(localized: "This file is already open for editing."))
            }
            beginEditing(recovered)
        }
    }

    private func beginEditing(_ recovered: FileEdits.Draft?) {
        render?.cancel()
        let original = editable.flatMap { recovered?.matches($0.text) == false ? nil : $0 }
        let contents = original?.text ?? ""
        let draft = recovered ?? .init(original: contents, text: contents)
        edit = Edit(original: original, draft: draft)
        Self.editors.add(self)
        contentUnavailableConfiguration = nil
        navigationItem.prompt = recovered == nil ? nil : String(localized: "Recovered unsaved edits")
        text.findInteraction?.dismissFindNavigator()
        if !text.text.utf8.elementsEqual(draft.text.utf8) || renderedMarkdown {
            text.preservingReadingPosition {
                self.text.font = ReadingSizes.current.codeFont(for: self.traitCollection.preferredContentSizeCategory, base: 14)
                self.text.textColor = .label
                self.text.text = draft.text
            }
        }
        let selection = line.flatMap { original?.range(ofLine: $0) } ?? text.editingSelection
        line = nil
        configureEditorButtons()
        updateFormatting()
        notifyEditorChanged()
        if text.isEditable {
            text.becomeFirstResponder()
            if NSMaxRange(selection) <= text.textStorage.length {
                text.selectedRange = selection
                text.scrollRangeToVisible(selection)
            }
        } else if let document, !draft.matches(document.text) {
            showCopyAlert(conflictMessage, conflict: true)
        }
    }

    private func configureEditorButtons() {
        navigationItem.titleMenuProvider = { [weak self] _ in
            guard let self, !saving else { return nil }
            return fileMenu(editActions())
        }
        let action: UIBarButtonItem
        if edit?.original != nil {
            action = UIBarButtonItem(barButtonSystemItem: .save, target: self, action: #selector(save))
            action.accessibilityIdentifier = "file.save"
        } else {
            action = UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Copy All")) { [weak self] _ in
                self?.copyAll()
            })
        }
        setFileAction(action)
        updateControls()
    }

    private func editActions() -> [UIMenuElement] {
        guard let edit else { return [] }
        var actions: [UIMenuElement] = []
        if let undo = text.undoManager, edit.original != nil {
            actions.append(UIAction(title: undo.undoMenuItemTitle, image: UIImage(systemName: "arrow.uturn.backward"),
                                    attributes: undo.canUndo ? [] : .disabled) { [weak undo] _ in undo?.undo() })
            actions.append(UIAction(title: undo.redoMenuItemTitle, image: UIImage(systemName: "arrow.uturn.forward"),
                                    attributes: undo.canRedo ? [] : .disabled) { [weak undo] _ in undo?.redo() })
        }
        if edit.original != nil {
            actions.append(UIAction(title: String(localized: "Copy All"), image: UIImage(systemName: "doc.on.doc")) {
                [weak self] _ in self?.copyAll()
            })
        }
        actions.append(UIAction(title: String(localized: "Find"), image: UIImage(systemName: "magnifyingglass")) {
            [weak self] _ in self?.text.findInteraction?.presentFindNavigator(showingReplace: false)
        })
        actions.append(UIAction(title: String(localized: "Compare with server"), image: UIImage(systemName: "plusminus")) {
            [weak self] _ in self?.compare()
        })
        actions.append(UIAction(title: String(localized: "View server file"), image: UIImage(systemName: "doc.text")) {
            [weak self] _ in self?.viewServerFile()
        })
        actions.append(UIAction(title: String(localized: "Done"), image: UIImage(systemName: "checkmark")) {
            [weak self] _ in self?.done()
        })
        if edit.changed {
            actions.append(UIAction(title: String(localized: "Discard"), image: UIImage(systemName: "trash"),
                                    attributes: .destructive) { [weak self] _ in self?.confirmDiscard() })
        }
        return actions
    }

    private func copyAll() {
        UIPasteboard.general.string = text.text
    }

    private func viewServerFile() {
        let reader = SourceFileViewController(files: files, path: path, line: nil)
        reader.serverCopy = true
        reader.renderedMarkdown = false
        navigationController?.pushViewController(reader, animated: true)
    }

    private func stillEditing(_ draft: FileEdits.Draft) -> Bool {
        guard let current = edit?.draft, !saving else { return false }
        return current.baseline == draft.baseline && current.text.utf8.elementsEqual(draft.text.utf8)
    }

    private func compare() {
        guard let draft = edit?.draft else { return }
        performAction { [weak self, files, path] in
            let latest = try await files.read(path)
            guard let self, stillEditing(draft), navigationController?.topViewController === self else { return }
            guard !latest.truncated else {
                throw RPCError(String(localized: "Partial file. Open the full file from the menu."))
            }
            let page = GitDiffViewController(title: String(localized: "Compare with server")) {
                [FileComparison.patch(path: path, server: latest.text, draft: draft.text)]
            }
            page.navigationItem.prompt = String(localized: "− Server file   + Draft")
            if files.environment.permissions.contains("filesystem:write"), latest.editable, !draft.matches(latest.text) {
                let button = UIButton(type: .system, primaryAction: UIAction(title: String(localized: "Edit draft")) {
                    [weak self, weak page] _ in
                    guard let self, let page else { return }
                    self.confirmReview(draft, latest: latest, from: page)
                })
                // A table header can retain the full display width inside a Duo column.
                let header = UIView(frame: CGRect(x: 0, y: 0, width: view.bounds.width, height: 48))
                button.translatesAutoresizingMaskIntoConstraints = false
                header.addSubview(button)
                NSLayoutConstraint.activate([
                    button.leadingAnchor.constraint(equalTo: header.safeAreaLayoutGuide.leadingAnchor, constant: 20),
                    button.centerYAnchor.constraint(equalTo: header.centerYAnchor),
                    button.heightAnchor.constraint(equalToConstant: 48)
                ])
                page.tableView.tableHeaderView = header
            }
            navigationController?.pushViewController(page, animated: true)
        }
    }

    private func confirmReview(_ draft: FileEdits.Draft, latest: WorkspaceDocument, from page: UIViewController) {
        let alert = UIAlertController(
            title: String(localized: "Edit against this version?"),
            message: String(localized: "Save will replace the server file with your draft. Copy any server changes you want to keep into your draft first."),
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Edit draft"), style: .default) { [weak self, weak page] _ in
            guard let page else { return }
            self?.keepDraft(draft, against: latest, from: page)
        })
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        page.present(alert, animated: true)
    }

    private func keepDraft(_ draft: FileEdits.Draft, against latest: WorkspaceDocument, from page: UIViewController) {
        guard stillEditing(draft), let next = FileComparison.keep(draft, against: latest) else { return }
        // Only change the local baseline after the user has reviewed it.
        // Save checks the server again against this exact version.
        saving = true
        updateControls()
        writing?.cancel()
        writing = Task {
            do {
                try await FileEdits.shared.save(next, for: editKey)
                edit = Edit(original: latest, draft: next)
                document = latest
                localFailure = false
                navigationItem.prompt = nil
                saving = false
                configureEditorButtons()
                if navigationController?.topViewController === page {
                    focusOnReturn = true
                    navigationController?.popViewController(animated: true)
                }
            } catch {
                saving = false
                updateControls()
                page.reportFailure(error)
            }
            writing = nil
        }
    }

    override var keyCommands: [UIKeyCommand]? {
        guard edit?.original != nil else { return nil }
        return [UIKeyCommand(input: "s", modifierFlags: .command, action: #selector(save))]
    }

    func textViewDidChange(_ textView: UITextView) {
        guard edit != nil, !saving else { return }
        edit?.draft.text = textView.text
        updateControls()
        format(delayed: true)
        persist()
    }

    private func persist() {
        guard let draft = edit?.draft else { return }
        writing?.cancel()
        // Retain this screen through the final write if Back removes it immediately.
        writing = Task { [weak window = viewIfLoaded?.window] in
            do {
                try await FileEdits.shared.save(draft, for: editKey)
                guard !Task.isCancelled else { return }
                if localFailure { navigationItem.prompt = nil }
                localFailure = false
            } catch {
                guard !Task.isCancelled else { return }
                if !localFailure {
                    localFailure = true
                    navigationItem.prompt = String(localized: "Couldn’t save")
                    showCopyAlert(String(localized: "Couldn’t keep a local copy. Save or copy your edits before leaving."),
                                  fallback: window?.rootViewController)
                }
            }
            writing = nil
        }
    }

    @objc private func flushEdits() {
        guard let writing else { return }
        BackgroundSave.run("Save file edits") { await writing.value }
    }

    private func updateControls() {
        guard let edit else { return }
        navigationItem.pinnedTrailingGroup?.barButtonItems.first?.isEnabled = edit.changed && !saving
        if text.isEditable != (edit.original != nil && !saving) { text.isEditable = edit.original != nil && !saving }
    }

    private func done() {
        guard !saving else { return }
        text.resignFirstResponder()
        Task {
            await writing?.value
            guard edit != nil, !saving, writing == nil else { return }
            guard !localFailure else {
                showCopyAlert(String(localized: "Couldn’t keep a local copy. Save or copy your edits before leaving."))
                return
            }
            leaveEditor()
        }
    }

    private func leaveEditor(saved: WorkspaceDocument? = nil, cleanupError: Error? = nil) {
        text.resignFirstResponder()
        text.findInteraction?.dismissFindNavigator()
        text.isEditable = false
        Self.editors.remove(self)
        edit = nil
        saving = false
        localFailure = false
        notifyEditorChanged()
        if let saved {
            hasRecovery = cleanupError != nil
            document = saved
            display()
            if let cleanupError, viewIfLoaded?.window != nil { reportFailure(cleanupError) }
        } else {
            read(keepingPosition: true)
        }
    }

    private func confirmDiscard() {
        guard !saving, let edit else { return }
        let message = edit.original == nil ? String(localized: "These edits can’t replace the current file. Copy them before discarding.") : nil
        let alert = UIAlertController(title: String(localized: "Discard changes?"), message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
            self?.finish(nil)
        })
        alert.addAction(UIAlertAction(title: String(localized: "Keep Editing"), style: .cancel))
        present(alert, animated: true)
    }

    private func finish(_ saved: WorkspaceDocument?) {
        saving = true
        updateControls()
        writing?.cancel()
        writing = Task {
            do {
                try await FileEdits.shared.save(nil, for: editKey)
                writing = nil
                leaveEditor(saved: saved)
            } catch {
                writing = nil
                if let saved {
                    // The server already accepted the write. Only local cleanup failed.
                    leaveEditor(saved: saved, cleanupError: error)
                } else {
                    showError(String(localized: "Couldn’t discard this draft."))
                }
            }
        }
    }

    @objc private func save() {
        guard !saving else { return }
        text.unmarkText()
        guard let edit, let original = edit.original, edit.changed else { return }
        saving = true
        updateControls()
        Task {
            do {
                let latest = try await files.read(path)
                let payload = try original.writePayload(draft: edit.draft, cwd: files.cwd, path: path, latest: latest)
                _ = try await files.rpc.call("projects.writeFile", payload)
                finish(try WorkspaceDocument(["contents": .string(edit.draft.text), "truncated": false]))
            } catch {
                let conflict = FileEditConflict.matches(error)
                showError(conflict ? conflictMessage : error.localizedDescription, conflict: conflict)
            }
        }
    }

    private var conflictMessage: String {
        String(localized: "The file changed on the server. Your edits are still here.")
    }

    private func showError(_ message: String, conflict: Bool = false) {
        saving = false
        updateControls()
        showCopyAlert(message, conflict: conflict)
    }

    private func showCopyAlert(_ message: String, conflict: Bool = false, fallback: UIViewController? = nil) {
        // A disk error can arrive after Back has already removed this file.
        guard let presenter = viewIfLoaded?.window != nil ? self : fallback?.frontController,
              presenter.presentedViewController == nil else { return }
        let alert = UIAlertController(
            title: String(localized: "Couldn’t save"), message: message, preferredStyle: .alert)
        if conflict {
            alert.addAction(UIAlertAction(title: String(localized: "Compare with server"), style: .default) { [weak self] _ in
                self?.compare()
            })
            alert.addAction(UIAlertAction(title: String(localized: "View server file"), style: .default) { [weak self] _ in
                self?.viewServerFile()
            })
        }
        alert.addAction(UIAlertAction(title: String(localized: "Copy All"), style: .default) { [contents = text.text] _ in
            UIPasteboard.general.string = contents
        })
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .cancel))
        presenter.present(alert, animated: true)
    }
}
