import UIKit

struct WorkspaceDocument {
    let text: String
    let editable: Bool
    let truncated: Bool
    var canFormat: Bool { text.utf8.count <= 256 * 1024 }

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

    @concurrent func format(
        markdown: Bool, language: String, sizes: ReadingSizes, category: UIContentSizeCategory,
        width: CGFloat, line: Int?
    ) async -> sending (NSAttributedString, NSRange?) {
        let result: NSAttributedString
        if !canFormat {
            let font = sizes.codeFont(for: category, base: 14)
            result = NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: UIColor.label])
        } else if markdown {
            result = ChatMarkdown.render(text, category: category, width: width, sizes: sizes)
        } else {
            result = ChatCode.highlight(text, language: language, font: sizes.codeFont(for: category, base: 14))
        }
        return (result, line.map(range(ofLine:)))
    }
}

extension WorkspaceFiles {
    func read(_ path: String) async throws -> WorkspaceDocument {
        let result = try await rpc.call("projects.readFile", ["cwd": .string(cwd), "relativePath": .string(path)])
        return try WorkspaceDocument(result)
    }
}

private func configureSourceText(_ text: UITextView, in view: UIView) {
    text.backgroundColor = .black
    text.textColor = .label
    text.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
    text.keyboardDismissMode = .interactive
    text.isFindInteractionEnabled = true
    text.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(text)
    NSLayoutConstraint.activate([
        text.topAnchor.constraint(equalTo: view.topAnchor),
        text.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
        text.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
        text.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
    ])
}

final class SourceFileViewController: UIViewController, UITextViewDelegate {
    private let files: WorkspaceFiles
    private let path: String
    private let editKey: FileEdits.Key
    private var line: Int?
    private let text = UITextView(usingTextLayoutManager: true)
    private var document: WorkspaceDocument?
    private var hasRecovery = false
    private var renderedMarkdown = false
    private var hasRendered = false
    private var width: CGFloat = 0
    private var request: Task<Void, Never>?
    private var render: Task<Void, Never>?

    private var ext: String { (path as NSString).pathExtension.lowercased() }
    private var isMarkdown: Bool { ["md", "markdown", "mdown"].contains(ext) }
    private var editable: WorkspaceDocument? {
        guard document?.editable == true, !WorkspaceFiles.isAbsolute(path),
              files.environment.permissions.contains("filesystem:write") else { return nil }
        return document
    }

    init(files: WorkspaceFiles, path: String, line: Int?) {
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
        configureSourceText(text, in: view)
        text.isEditable = false
        text.delegate = self
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: SourceFileViewController, _) in
            self.updateFormatting()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFormatting),
                                               name: ReadingSizes.didChange, object: nil)
        read()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let available = floor(text.bounds.width - text.textContainerInset.left - text.textContainerInset.right - 10)
        if available > 0, width != available {
            width = available
            if renderedMarkdown { updateFormatting() }
        }
    }

    private func read() {
        request?.cancel()
        render?.cancel()
        document = nil
        navigationItem.rightBarButtonItems = nil
        navigationItem.prompt = nil
        text.attributedText = nil
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        request = Task { [weak self, files, path, editKey] in
            let recovery = await FileEdits.shared.contains(editKey)
            guard !Task.isCancelled else { return }
            self?.hasRecovery = recovery && !WorkspaceFiles.isAbsolute(path)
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
                navigationItem.rightBarButtonItem = editButton
            }
        }
    }

    private var editButton: UIBarButtonItem? {
        if editable != nil {
            return UIBarButtonItem(systemItem: .edit, primaryAction: UIAction { [weak self] _ in self?.editFile() })
        }
        // A missing or read-only file can still have local edits to copy or discard.
        guard hasRecovery else { return nil }
        return UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Draft")) { [weak self] _ in self?.editFile() })
    }

    private func preview() {
        AttachmentPreview.presentWorkspaceFile(path, files: files, from: self)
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
        var buttons = [UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: UIMenu(children: actions))]
        if let editButton { buttons.append(editButton) }
        navigationItem.rightBarButtonItems = buttons
        navigationItem.prompt = document.truncated ? String(localized: "Partial file. Open the full file from the menu.")
            : hasRecovery ? String(localized: "Draft saved") : nil
        hasRendered = false
        updateFormatting()
    }

    @objc private func updateFormatting() {
        guard let document else { return }
        render?.cancel()
        let category = traitCollection.preferredContentSizeCategory
        let sizes = ReadingSizes.current
        let markdown = renderedMarkdown && document.canFormat
        if hasRendered, !markdown {
            let font = sizes.codeFont(for: category, base: 14)
            let storage = text.textStorage
            guard storage.length > 0, storage.attribute(.font, at: 0, effectiveRange: nil) as? UIFont != font else { return }
            text.preservingReadingPosition {
                storage.addAttribute(.font, value: font, range: NSRange(location: 0, length: storage.length))
            }
            return
        }
        let available = max(1, width)
        let language = ext
        let target = line
        render = Task { [weak self] in
            let formatted = await document.format(
                markdown: markdown, language: language, sizes: sizes,
                category: category, width: available, line: target)
            guard let self, !Task.isCancelled else { return }
            if hasRendered {
                text.preservingReadingPosition { self.text.attributedText = formatted.0 }
            } else {
                text.attributedText = formatted.0
                hasRendered = true
            }
            if let selection = formatted.1 {
                line = nil
                text.selectedRange = selection
                text.scrollRangeToVisible(selection)
            }
        }
    }

    private func editFile() {
        performAction { [weak self, editKey] in
            let recovered = try await FileEdits.shared.read(editKey)
            guard let self, viewIfLoaded?.window != nil, presentedViewController == nil,
                  recovered != nil || editable != nil else { return }
            presentEditor(recovered)
        }
    }

    private func presentEditor(_ recovered: FileEdits.Draft?) {
        let editor = WorkspaceEditor(files: files, path: path, key: editKey, original: editable, recovered: recovered)
        editor.onFinish = { [weak self] saved, error in
            guard let self else { return }
            if let saved {
                self.hasRecovery = error != nil
                self.document = saved
                self.display()
            } else { self.read() }
            if let error { self.reportFailure(error) }
        }
        let navigation = WorkspaceColumn(rootViewController: editor)
        navigation.modalPresentationStyle = .pageSheet
        if let tools = navigationController as? ThreadTools {
            if #available(iOS 26, *) { editor.navigationItem.subtitle = navigationItem.subtitle }
            if let source = tools.source, let workspace = source.workspace {
                workspace.placeSheet(navigation, leading: workspace.toolsUseLeadingColumn(for: source))
            }
        }
        present(navigation, animated: true)
    }
}

private final class WorkspaceEditor: UIViewController, UITextViewDelegate, UIAdaptivePresentationControllerDelegate {
    let files: WorkspaceFiles
    let path: String
    let key: FileEdits.Key
    let original: WorkspaceDocument?
    var onFinish: ((WorkspaceDocument?, Error?) -> Void)?
    private var draft: FileEdits.Draft
    private var writing: Task<Void, Never>?
    private var changed: Bool
    private var warned = false
    private let text = PlainReadingTextView(.code)
    private var saving = false

    init(files: WorkspaceFiles, path: String, key: FileEdits.Key, original: WorkspaceDocument?, recovered: FileEdits.Draft?) {
        self.files = files
        self.path = path
        self.key = key
        let contents = original?.text ?? ""
        draft = recovered ?? .init(original: contents, text: contents)
        changed = recovered != nil
        self.original = recovered?.matches(contents) == false ? nil : original
        super.init(nibName: nil, bundle: nil)
        title = (path as NSString).lastPathComponent
        if recovered != nil { navigationItem.prompt = String(localized: "Recovered unsaved edits") }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        configureSourceText(text, in: view)
        text.autocapitalizationType = .none
        text.autocorrectionType = .no
        text.spellCheckingType = .no
        text.smartDashesType = .no
        text.smartQuotesType = .no
        text.smartInsertDeleteType = .no
        text.text = draft.text
        text.delegate = self
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            barButtonSystemItem: .cancel, target: self, action: #selector(cancel))
        if original != nil {
            navigationItem.rightBarButtonItem = UIBarButtonItem(
                barButtonSystemItem: .save, target: self, action: #selector(save))
        } else {
            let copy = UIAction(title: String(localized: "Copy All")) { [weak self] _ in
                guard let self else { return }
                UIPasteboard.general.string = text.text
                navigationItem.rightBarButtonItem?.title = String(localized: "Copied")
            }
            navigationItem.rightBarButtonItem = UIBarButtonItem(primaryAction: copy)
        }
        navigationController?.presentationController?.delegate = self
        updateControls()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if text.isEditable { text.becomeFirstResponder() }
    }

    override var keyCommands: [UIKeyCommand]? {
        guard original != nil else { return nil }
        return [UIKeyCommand(input: "s", modifierFlags: .command, action: #selector(save))]
    }

    func textViewDidChange(_ textView: UITextView) {
        if !changed {
            changed = true
            updateControls()
        }
        draft.text = textView.text
        writing?.cancel()
        writing = Task { [weak self, draft, key] in
            do { try await FileEdits.shared.save(draft, for: key) }
            catch {
                guard !Task.isCancelled, let self, !warned else { return }
                warned = true
                navigationItem.prompt = String(localized: "Couldn’t save")
                showCopyAlert(String(localized: "Couldn’t keep a local copy. Save or copy your edits before leaving."))
            }
        }
    }

    private func updateControls() {
        navigationController?.isModalInPresentation = changed || saving
        navigationItem.leftBarButtonItem?.isEnabled = !saving
        navigationItem.rightBarButtonItem?.isEnabled = changed && !saving
        text.isEditable = original != nil && !saving
    }

    func presentationControllerDidAttemptToDismiss(_ presentationController: UIPresentationController) { cancel() }

    @objc private func cancel() {
        guard !saving else { return }
        guard changed else { dismiss(animated: true); return }
        if let original, text.text.utf8.elementsEqual(original.text.utf8) {
            finish(nil)
            return
        }
        let message = original == nil ? String(localized: "These edits can’t replace the current file. Copy them before discarding.") : nil
        let alert = UIAlertController(
            title: String(localized: "Discard changes?"), message: message, preferredStyle: .alert)
        alert.addAction(
            UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
                self?.finish(nil)
            })
        if original == nil {
            alert.addAction(UIAlertAction(title: String(localized: "Close"), style: .default) { [weak self] _ in
                self?.dismiss(animated: true)
            })
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        } else {
            alert.addAction(UIAlertAction(title: String(localized: "Keep Editing"), style: .cancel))
        }
        present(alert, animated: true)
    }

    private func finish(_ saved: WorkspaceDocument?) {
        saving = true
        updateControls()
        writing?.cancel()
        Task {
            do {
                try await FileEdits.shared.save(nil, for: key)
                dismiss(animated: true) { self.onFinish?(saved, nil) }
            } catch {
                guard let saved else {
                    showError(String(localized: "Couldn’t discard this draft."))
                    return
                }
                // The server already accepted the write. Only local cleanup failed.
                dismiss(animated: true) { self.onFinish?(saved, error) }
            }
        }
    }

    @objc private func save() {
        guard let original, !saving, navigationItem.rightBarButtonItem?.isEnabled == true else { return }
        let contents = text.text ?? ""
        saving = true
        updateControls()
        Task {
            do {
                // The write RPC has no revision parameter. Check for intervening changes before saving.
                let latest = try await files.read(path)
                guard original.canReplace(latest) else {
                    showError(String(localized: "These edits can’t replace the current file. Copy them before discarding."))
                    return
                }
                _ = try await files.rpc.call(
                    "projects.writeFile",
                    [
                        "cwd": .string(files.cwd), "relativePath": .string(path), "contents": .string(contents),
                    ])
                let saved = try WorkspaceDocument(["contents": .string(contents), "truncated": false])
                finish(saved)
            } catch {
                showError(error.localizedDescription)
            }
        }
    }

    private func showError(_ message: String) {
        saving = false
        updateControls()
        showCopyAlert(message)
    }

    private func showCopyAlert(_ message: String) {
        let alert = UIAlertController(
            title: String(localized: "Couldn’t save"), message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Copy All"), style: .default) { [weak self] _ in
            guard let self else { return }
            UIPasteboard.general.string = text.text
        })
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        present(alert, animated: true)
    }
}
