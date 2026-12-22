import UIKit

// A repair and a normal save both keep the host's byte order mark and write capabilities.
struct FileWriteOptions: Sendable {
    let exchange: Bool
    let needsHostUpdate: Bool
    let createOnly: Bool
    let checkout: FileCheckout?
    fileprivate(set) var hasBOM: Bool

    init(_ json: JSON, hasBOM: Bool) {
        checkout = json.object?["checkout"].map(FileCheckout.init)
        let canSwap = json["supportsFileExchange"] == true
        let canReplace = canSwap && checkout != nil && checkout != .unavailable
        needsHostUpdate = canReplace && json["supportsGuardedFileExchange"] == .null
        exchange = canReplace && json["supportsGuardedFileExchange"] == true
        createOnly = json["supportsCreateOnly"] == true && checkout != .unavailable
        self.hasBOM = hasBOM
    }

    func matches(_ draft: FileEdits.Draft) -> Bool {
        checkout != .unavailable && checkout == draft.checkout
    }

    func copy(_ draft: FileEdits.Draft, cwd: String, path: String) -> JSON? {
        var options = self
        if !matches(draft), let original = draft.hasBOM { options.hasBOM = original }
        guard createOnly, draft.saveIssue(retainingBOM: options.hasBOM) == nil else { return nil }
        let contents = WorkspaceDocument(saved: draft.text, using: options).source
        let update: JSON = ["contents": .string(contents)]
        let create: JSON = checkout.map { ["checkout": $0.json, "update": update] } ?? update
        return ["cwd": .string(cwd), "relativePath": .string(path), "create": create]
    }
}

struct WorkspaceDocument {
    static let bom = Data("\u{feff}".utf8)
    let text: String
    let editable: Bool
    let truncated: Bool
    let writes: FileWriteOptions
    let watchVersion: String?
    var source: String { writes.hasBOM ? "\u{feff}" + text : text }
    var bytes: Data { Data(source.utf8) }
    static let formattingLimit = 256 * 1024
    var canFormat: Bool { text.utf8.count <= Self.formattingLimit }

    init(_ json: JSON) throws {
        // A missing file comes back with the same bytes as an empty one.
        if json["exists"] == false { throw CocoaError(.fileReadNoSuchFile) }
        if json["invalidUtf8Base64"] != .null { throw try DamagedFile(json) }
        guard let text = json["contents"].string else { throw CocoaError(.fileReadCorruptFile) }
        self.text = text
        watchVersion = json["watchVersion"].string
        truncated = json["truncated"].bool != false
        editable = !truncated && json["readOnly"].bool != true
        // The host decodes away one UTF-8 BOM but reports the original byte count.
        let length = json["byteLength"].int
        let hasBOM = !truncated && length == text.utf8.count + Self.bom.count
        guard truncated || hasBOM || length == text.utf8.count else { throw CocoaError(.fileReadCorruptFile) }
        writes = FileWriteOptions(json, hasBOM: hasBOM)
    }

    init(saved: String, using options: FileWriteOptions) {
        watchVersion = nil
        let prefixed = saved.utf8.starts(with: Self.bom)
        text = prefixed ? String(decoding: saved.utf8.dropFirst(Self.bom.count), as: UTF8.self) : saved
        var options = options
        if prefixed { options.hasBOM = true }
        writes = options
        editable = true
        truncated = false
    }

    func contains(_ draft: FileEdits.Draft) -> Bool {
        guard !truncated, writes.matches(draft) else { return false }
        if text.utf8.elementsEqual(draft.text.utf8) { return true }
        return writes.hasBOM && draft.text.utf8.starts(with: Self.bom)
            && text.utf8.elementsEqual(draft.text.utf8.dropFirst(Self.bom.count))
    }

    static func range(ofLine number: Int, in value: NSString) -> NSRange {
        var offset = 0
        for _ in 1..<max(1, number) {
            guard offset < value.length else { break }
            offset = NSMaxRange(value.lineRange(for: NSRange(location: offset, length: 0)))
        }
        let start = NSRange(location: offset, length: 0)
        return offset == value.length ? start : value.lineRange(for: start)
    }

    enum Save {
        case current, copies, review, protected, invalid(String), write(JSON)
    }

    func save(_ draft: FileEdits.Draft, cwd: String, path: String, agentWorking: Bool = false,
              deletingCopiesMatching expected: Data? = nil) -> Save {
        guard writes.matches(draft) else { return .review }
        // Permission to remove local copies never authorizes a host write.
        if let expected {
            return contains(draft) && bytes == expected ? .current : .review
        }
        // A previous write may have reached the host even if its reply never arrived.
        if contains(draft) { return draft.backup == nil ? .current : .copies }
        guard editable, draft.matches(text) else { return .review }
        if let issue = draft.saveIssue(retainingBOM: writes.hasBOM) { return .invalid(issue) }
        guard !agentWorking, writes.exchange else { return .protected }
        return .write([
            "cwd": .string(cwd), "relativePath": .string(path),
            "exchange": draft.exchange(["contents": .string(draft.text), "expectedContentSha256": .string(draft.baseline)]),
        ])
    }

    static func saveFailure(_ error: Error, attemptedWrite: Bool) -> String {
        let retry = String(localized: "Save not confirmed. Tap Save to check the file and try again.")
        // RPCClient sends its temporary connection status as a plain RPCError.
        if let rpc = error as? RPCError, rpc.detail == .null, rpc.message == String(localized: "Reconnecting…") {
            return attemptedWrite ? retry : String(localized: "Offline. Reconnect to save on the server.")
        }
        if let rpc = error as? RPCError, rpc.detail["cwd"].string != nil {
            if attemptedWrite, rpc.detail["failure"] == "operation_failed",
               let path = rpc.detail["operationPath"].string, path != rpc.detail["resolvedPath"].string {
                let folder = ((path as NSString).deletingLastPathComponent as NSString).lastPathComponent
                if folder.hasPrefix(".t3-save-") {
                    return String(localized: "Save stopped. Check the recovery folder \(folder) beside the server file before saving again.")
                }
            }
            if rpc.detail["failure"] == "binary_file" {
                return String(localized: "This server can’t open the file as text. Use Save to Files to keep a copy of your draft.")
            }
            return attemptedWrite ? retry : String(localized: "Couldn’t open as text")
        }
        return attemptedWrite ? retry + " " + error.localizedDescription : error.localizedDescription
    }

    @concurrent static func format(
        _ text: String, markdown: Bool, indexed: Bool, language: String, font: UIFont,
        sizes: ReadingSizes, category: UIContentSizeCategory, width: CGFloat
    ) async -> sending (NSAttributedString, [Int]?) {
        if text.utf8.count > formattingLimit {
            let style = NSMutableParagraphStyle()
            style.lineBreakMode = .byCharWrapping
            return (NSAttributedString(string: text, attributes: [
                .font: font, .foregroundColor: UIColor.label, .paragraphStyle: style,
            ]), [])
        }
        if markdown {
            return (ChatMarkdown.render(text, category: category, width: width, sizes: sizes), [])
        }
        return InlineSourceTextView.styleSource(text, language: language, font: font, indexed: indexed)
    }

}

enum FileEditConflict {
    static func matches(_ error: Error) -> Bool {
        guard let detail = (error as? RPCError)?.detail else { return false }
        return detail["_tag"] == "ProjectWriteFileError" && detail["failure"] == "content_changed"
    }
}

extension WorkspaceFiles {
    func read(_ path: String, forDraft: Bool = false, watching: Bool = false) async throws -> WorkspaceDocument {
        var input: JSON = ["cwd": .string(cwd), "relativePath": .string(path)]
        if watching { input["includeWatchVersion"] = true }
        if watching || forDraft { input["allowMissing"] = true }
        if forDraft { input["includeInvalidUtf8"] = true }
        if !Self.isAbsolute(path), environment.permissions.contains("filesystem:write") {
            input["includeCheckout"] = true
        }
        let result = try await rpc.call("projects.readFile", input)
        return try WorkspaceDocument(result)
    }
}

final class SourceFileViewController: UIViewController, UITextViewDelegate {
    private let files: WorkspaceFiles
    private let path: String
    private var editKey: FileEdits.Key
    private var line: Int?
    private var pendingScroll: SourceScroll?
    private var column: DiagnosticColumn?
    private var unmatchedDiagnostic: String?
    let text = InlineSourceTextView()
    private lazy var columns = TextColumns(text)
    private lazy var search = ToolFindBar(text: text)
    private lazy var searchHeight = search.heightAnchor.constraint(equalToConstant: 0)
    private var resumeEdit: Bool
    private var focusOnReturn = false
    private var typingBeforeSidebar = false
    private var leftForChatWhileTyping = false
    private var serverCopy = false
    private var copyLanguage: String?
    private var document: WorkspaceDocument? {
        didSet {
            unmatchedDiagnostic = nil
            if let document, !document.truncated, let edit, document.writes.matches(edit) {
                self.edit?.hasBOM = document.writes.hasBOM
            }
            if edit != nil, oldValue?.writes.needsHostUpdate != document?.writes.needsHostUpdate {
                updateFileStatus()
            }
            watchIfVisible()
        }
    }
    private var hasRecovery = false
    private var renderedMarkdown = false
    private var prefersTable = false
    private var table: DelimitedTable?
    private var scrolling: Bool {
        if let table { return table.isDragging || table.isDecelerating }
        return text.isDragging || text.isDecelerating || columns.isDragging || columns.isDecelerating
    }
    private var width: CGFloat = 0
    private var preparedRead: (() -> Void)?
    private var request: Task<Void, Never>? {
        didSet {
            preparedRead = nil
            cancelRefresh()
            if request == nil { refreshChangedFile() }
        }
    }
    private var connection: Task<Void, Never>?
    private var fileWatch: Task<Void, Never>?
    private var pendingWatchVersion: String?
    private var fileChanged = false
    private var watchStopped = false {
        didSet { if oldValue != watchStopped { updateFileStatus() } }
    }
    private var checkingForEdit = false {
        didSet { if oldValue != checkingForEdit { updateFileStatus() } }
    }
    private var updated: Task<Void, Never>? {
        didSet { if (updated == nil) != (oldValue == nil) { updateFileStatus() } }
    }
    private var refresh: Task<Void, Never>?
    private var refreshNotice = false
    private var offlineNotice = false
    private var policy: FileEdits.SavePolicy = .checked
    private var agentWorking = false
    private var exchangeUnavailable = false
    private var copyOnly: Bool { exchangeUnavailable || document?.writes.exchange == false }
    private var offersCopy: Bool { agentWorking || copyOnly || (policy != .checked && policy != .replace) }
    // A tap on Save authorizes this file only. Retry and repair keep their confirmation steps.
    private var checkedSave: Bool {
        !exchangeUnavailable && document?.writes.exchange == true && edit?.backup == nil && !writeConflict
    }
    private var writeConflict = false
    private var appeared = false
    private var render: Task<Void, Never>?

    private static let editors = NSHashTable<SourceFileViewController>.weakObjects()
    private var edit: FileEdits.Draft?
    // The baseline can be older than the server or unavailable offline. Returning
    // to those bytes is still an edit until the server confirms it has them.
    private var needsRecovery: Bool { edit?.needsRecovery(against: document) == true }
    private var hasSavedCopies: Bool {
        guard let edit, edit.backup != nil else { return false }
        return document?.contains(edit) == true
    }
    private weak var editorWindow: UIWindow?
    private(set) var writing: Task<Void, Never>?
    private var nextWrite = ContinuousClock.now
    let exportResult = exportLabel()
    private let readingStatus = promptLabel("", style: .footnote)
    private let fileContext = UILabel()
    private var actionsForSheet: (() -> UIMenu?)?
    private lazy var optionsButton = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), primaryAction:
        UIAction(title: String(localized: "File actions")) { [weak self] _ in
            guard let self, !saving, let menu = actionsForSheet?() else { return }
            showFileActions(menu)
        })
    private let notice = UIButton(type: .system)
    private lazy var noNotice = notice.heightAnchor.constraint(equalToConstant: 0)
    private var noticeAction: UIAction?
    private var dismissNoticeOnEdit = false
    private var localFailure: UIAction?
    // A host save sends the text from the tap. The live editor and its local
    // recovery file can keep changing until the host confirms those bytes.
    private enum Operation { case idle, local, sending }
    private var operation = Operation.idle {
        didSet { if !saving { refreshChangedFile() } }
    }
    private var saving: Bool { operation != .idle }
    private lazy var saveButton: UIBarButtonItem = {
        let button = UIButton(type: .system)
        var config: UIButton.Configuration
        if #available(iOS 26, *) { config = .prominentGlass() }
        else { config = .filled() }
        config.baseBackgroundColor = .appAccent
        config.baseForegroundColor = .ink(light: 0xffffff, dark: 0x000000)
        config.cornerStyle = .capsule
        config.titleLineBreakMode = .byTruncatingTail
        button.configuration = config
        button.setContentCompressionResistancePriority(.init(999), for: .horizontal)
        for dimension in [button.widthAnchor, button.heightAnchor] {
            let minimum = dimension.constraint(greaterThanOrEqualToConstant: 44)
            minimum.priority = .init(999)
            minimum.isActive = true
        }
        button.addTarget(self, action: #selector(editorAction), for: .primaryActionTriggered)
        let item = UIBarButtonItem(customView: button)
        if #available(iOS 26, *) { item.hidesSharedBackground = true }
        return item
    }()
    private var showsDone = false
    private lazy var undoButton = UIBarButtonItem(barButtonSystemItem: .undo, target: self, action: #selector(undoEdit))
    private lazy var redoButton = UIBarButtonItem(barButtonSystemItem: .redo, target: self, action: #selector(redoEdit))
    private lazy var historyGroup = UIBarButtonItemGroup(barButtonItems: [undoButton, redoButton], representativeItem: nil)
    private lazy var copiesButton = UIBarButtonItem(title: String(localized: "Copies"), primaryAction: reviewCopies)
    private lazy var copyButton = UIBarButtonItem(primaryAction: copyAll)
    var editingFilePath: String? { edit == nil ? nil : path }
    var isTyping: Bool { text.isEditable && text.isFirstResponder }
    var recentFilePath: String { displayPath }
    var restorationLocation: (directory: String, path: String)? {
        guard !serverCopy, let path = editKey.path(in: files.environment.id, cwd: files.cwd) else { return nil }
        return (files.cwd, path)
    }
    var readingLocation: (line: Int?, scroll: SourceScroll?) {
        if line != nil || pendingScroll != nil { return (line, pendingScroll) }
        if edit != nil { return (text.selectedLine, nil) }
        if prefersTable { return (nil, table?.readingLocation) }
        var location = text.readingLocation
        if renderedMarkdown, document?.canFormat == true { location.scroll?.view = .markdown }
        return location
    }
    var hasFileDraft: Bool { needsRecovery }
    var hasUnsavedText: Bool { edit.map { document?.contains($0) != true } ?? false }
    var draftFileKey: FileEdits.Key? { needsRecovery ? editKey : nil }
    var editingFileID: String? { edit == nil ? nil : editKey.identity }
    weak var visibleKeys: SourceKeys? {
        didSet {
            updateHistoryButtons()
            view.setNeedsLayout()
        }
    }
    var threadPane: ToolPane? {
        guard let pane = navigationController?.parent as? ToolPane, pane.showsThread else { return nil }
        return pane
    }

    func rememberEditorFocus(openingSidebar: Bool = false) {
        let typing = text.isFirstResponder
        if typing { text.finishTypingGroup() }
        // An overlay can close without ever switching conversations.
        if openingSidebar {
            typingBeforeSidebar = typing
        } else {
            if typing || typingBeforeSidebar { focusOnReturn = true }
            typingBeforeSidebar = false
        }
    }

    func sidebarDismissed() {
        typingBeforeSidebar = false
    }

    func switchToChat() {
        guard let threadPane else { return }
        text.finishTypingGroup()
        guard text.resignFirstResponder() else { return }
        leftForChatWhileTyping = true
        threadPane.showThread()
    }

    func resumeFromChat() {
        // An unfold can also reveal the file while the user is still typing in chat.
        if leftForChatWhileTyping { focusOnReturn = true }
    }

    // A recovered draft can be edited offline. Save always checks a fresh server copy.
    private var canEditDraft: Bool {
        !serverCopy && !WorkspaceFiles.isAbsolute(path) && files.environment.permissions.contains("filesystem:write")
            && document?.editable != false
    }

    private var ext: String { (path as NSString).pathExtension.lowercased() }
    private var isMarkdown: Bool { ["md", "markdown", "mdown"].contains(ext) }
    private var isTable: Bool { ext == "csv" || ext == "tsv" }
    private var editable: WorkspaceDocument? {
        guard !serverCopy, document?.editable == true, !WorkspaceFiles.isAbsolute(path),
              files.environment.permissions.contains("filesystem:write") else { return nil }
        return document
    }

    init(files: WorkspaceFiles, path: String, line: Int?, column: DiagnosticColumn? = nil,
         resumeEdit: Bool = false, scroll: SourceScroll? = nil) {
        self.resumeEdit = resumeEdit
        self.files = files
        self.path = path
        editKey = .init(environment: files.environment.id, cwd: files.cwd, path: path)
        self.line = line
        self.column = column
        pendingScroll = scroll
        super.init(nibName: nil, bundle: nil)
        title = (path as NSString).lastPathComponent
        renderedMarkdown = isMarkdown && line == nil && (scroll == nil || scroll?.view == .markdown)
        if case .table = scroll?.view { prefersTable = isTable && line == nil }
        else { prefersTable = isTable && line == nil && scroll == nil }
        navigationItem.largeTitleDisplayMode = .never
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        request?.cancel()
        connection?.cancel()
        fileWatch?.cancel()
        updated?.cancel()
        refresh?.cancel()
        render?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        text.accessibilityLabel = [String(localized: "Source"), title].compactMap { $0 }.joined(separator: ", ")
        // The nested tool bar can change height during a fold.
        text.contentInsetAdjustmentBehavior = .never
        columns.delegate = self
        view.addSubview(columns)
        text.columns = columns
        readingStatus.textAlignment = .center
        fileContext.font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .systemFont(ofSize: 13), maximumPointSize: 19)
        fileContext.adjustsFontForContentSizeCategory = true
        fileContext.isHidden = fileContext.text == nil
        fileContext.textAlignment = .center
        fileContext.lineBreakMode = .byTruncatingMiddle
        fileContext.accessibilityTraits = [.header, .staticText]
        let status = UIStackView(arrangedSubviews: [fileContext, readingStatus, exportResult])
        status.axis = .vertical
        status.setCustomSpacing(5, after: fileContext)
        status.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(status)
        notice.translatesAutoresizingMaskIntoConstraints = false
        notice.isHidden = true
        notice.clipsToBounds = true
        view.addSubview(notice)
        search.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(search)
        text.searchBar = search
        search.replacementOwner = self
        search.onReveal = { [weak self] in self?.rememberToolPosition() }
        search.onReplacementError = { [weak self] message in
            // A replacement error must leave any recovery or conflict notice available.
            guard let self else { return }
            let alert = paneAlert(title: String(localized: "Replace"), message: message)
            alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
            present(alert, animated: true)
        }
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            status.topAnchor.constraint(equalTo: safe.topAnchor),
            status.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
            status.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),
            notice.topAnchor.constraint(equalTo: status.bottomAnchor),
            notice.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            notice.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            noNotice,
            search.topAnchor.constraint(equalTo: notice.bottomAnchor),
            search.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 8),
            search.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -8),
            searchHeight,
            columns.topAnchor.constraint(equalTo: search.bottomAnchor),
            columns.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            columns.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            text.keyboardConstraint(in: view),
        ])
        text.isEditable = false
        text.delegate = self
        text.accessibilityOpenURL = { [weak self] url in
            if url.scheme == "t3-file" { self?.openFileLink(url) }
            else { UIApplication.shared.open(url) }
        }
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: SourceFileViewController, _) in
            self.updateFormatting()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFormatting),
                                               name: ReadingSizes.didChange, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(updateFormatting),
                                               name: ReadingPreferences.wrappingChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(flushEdits),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(checkForChanges),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(watchIfVisible),
                                               name: UIApplication.didBecomeActiveNotification, object: nil)
        // Replace All registers its undo after the text change. Keyboard shortcuts can also change either stack.
        for name in [Notification.Name.NSUndoManagerDidCloseUndoGroup, .NSUndoManagerDidUndoChange, .NSUndoManagerDidRedoChange] {
            NotificationCenter.default.addObserver(self, selector: #selector(historyChanged(_:)), name: name, object: nil)
        }
        NotificationCenter.default.addObserver(self, selector: #selector(updateProtection),
                                               name: FileEdits.protectionChanged, object: nil)
        updateProtection()
        if resumeEdit { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        else if request != nil { showLoading() }
        else { read() }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        columns.navigation = navigationController
        refreshAgentActivity()
        // An existing owner may need to present an alert after the transition.
        if resumeEdit, otherEditor == nil {
            resumeEdit = false
            editFile()
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        editorWindow = view.window
        if edit != nil { notifyEditorChanged() }
        if focusOnReturn, text.isEditable { text.becomeFirstResponder() }
        focusOnReturn = false
        leftForChatWhileTyping = false
        if resumeEdit {
            resumeEdit = false
            editFile()
        }
        connection?.cancel()
        connection = Task { [weak self, rpc = files.rpc, appeared] in
            var check = appeared
            for await status in await rpc.statusUpdates(connect: false) {
                guard !Task.isCancelled, let self else { return }
                if status == .connected {
                    if offlineNotice { hideNotice() }
                    if check { checkForChanges() }
                } else if case .disconnected(let reason, _) = status {
                    showUnavailableFile(reason)
                }
                check = true
            }
        }
        appeared = true
        watchIfVisible()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        connection?.cancel()
        connection = nil
        cancelRefresh()
        stopWatching()
        if edit != nil {
            persist(immediate: true)
            notifyEditorChanged()
        }
    }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        if edit != nil, size.width != view.bounds.width { text.finishTypingGroup() }
        if needsRecovery || writing != nil { persist(immediate: true) }
        super.viewWillTransition(to: size, with: coordinator)
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let size = view.safeAreaLayoutGuide.layoutFrame.insetBy(dx: 8, dy: 0).size
        searchHeight.constant = search.isHidden ? 0 : search.sizeThatFits(size).height
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        text.updateKeyboard()
        if edit != nil, let current = navigationItem.pinnedTrailingGroup?.barButtonItems.last {
            placeEditorAction(current)
        }
        let available = floor(columns.bounds.width - text.textContainerInset.left - text.textContainerInset.right - 10)
        if available > 0, width != available {
            width = available
            if renderedMarkdown, edit == nil { updateFormatting() }
        }
        if let preparedRead, available > 0, view.window != nil {
            self.preparedRead = nil
            preparedRead()
        }
    }

    private func showUnavailableFile(_ reason: String) {
        guard document != nil || edit != nil, !saving, notice.isHidden || refreshNotice else { return }
        if reason != String(localized: "Reconnecting…") {
            showNotice(reason)
        } else {
            showNotice(offlineMessage)
            offlineNotice = true
        }
        refreshNotice = true
    }

    private var offlineMessage: String {
        edit == nil ? String(localized: "Offline. Showing the last copy.")
            : String(localized: "Offline. Reconnect to save on the server.")
    }

    @objc private func watchIfVisible() {
        guard !serverCopy, connection != nil, fileWatch == nil, let document,
              viewIfLoaded?.window != nil, UIApplication.shared.applicationState != .background else { return }
        guard document.watchVersion != nil else { watchStopped = true; return }
        fileWatch = Task { [weak self, files, path] in
            let input: JSON = ["cwd": .string(files.cwd), "relativePath": .string(path)]
            do {
                for try await version in try await files.rpc.stream("subscribeProjectFile", input) {
                    guard let self, !Task.isCancelled else { return }
                    watchStopped = false
                    // An initial watch event can race the checkout check on return. Compare
                    // it with the result of that read before starting another one.
                    if refresh != nil, let version = version.string {
                        pendingWatchVersion = version
                        continue
                    }
                    if let current = self.document?.watchVersion, version.string == current { continue }
                    checkForChanges()
                }
            } catch {
                // A failed stream and a clean server close both need a manual reload.
            }
            guard !Task.isCancelled, let self else { return }
            fileWatch = nil
            watchStopped = true
        }
    }

    private func stopWatching() {
        fileWatch?.cancel()
        fileWatch = nil
        fileChanged = false
    }

    private var openingEditor: Bool { edit == nil && Self.editors.contains(self) }

    private func cancelRefresh() {
        if refresh != nil { fileChanged = true }
        pendingWatchVersion = nil
        refresh?.cancel()
        refresh = nil
    }

    @objc private func checkForChanges() {
        guard viewIfLoaded?.window != nil else { return }
        fileChanged = true
        refreshChangedFile()
    }

    // Coalesce changes that arrive during a read. A fast writer must not starve a slow connection.
    private func refreshChangedFile(accepting checkout: FileCheckout? = nil) {
        guard fileChanged, refresh == nil, !saving, request == nil, !openingEditor,
              viewIfLoaded?.window != nil, !scrolling else { return }
        fileChanged = false
        if edit == nil, document == nil {
            read(keepingPosition: true)
            return
        }
        refresh = Task { [weak self, files, path, serverCopy, pending = edit] in
            defer {
                if !Task.isCancelled, let self {
                    refresh = nil
                    if let pendingWatchVersion, pendingWatchVersion != document?.watchVersion { fileChanged = true }
                    pendingWatchVersion = nil
                    refreshChangedFile()
                }
            }
            do {
                let latest = try await files.read(path, forDraft: pending != nil, watching: !serverCopy)
                guard let self, !Task.isCancelled, !saving else { return }
                if scrolling {
                    fileChanged = true
                    return
                }
                if edit != nil {
                    if refreshNotice { hideNotice() }
                    refreshEditor(latest, pending: pending)
                } else if let previous = document, canRefreshReader(with: latest, accepting: checkout) {
                    let changed = !previous.text.utf8.elementsEqual(latest.text.utf8)
                    if changed || previous.truncated != latest.truncated || previous.editable != latest.editable {
                        await formatSource(replacing: latest)
                    } else {
                        if refreshNotice { hideNotice() }
                        document = latest
                    }
                }
            } catch {
                guard let self, !Task.isCancelled, !saving else { return }
                if let edit, let damage = error as? DamagedFile {
                    document = nil
                    updateControls()
                    persist(immediate: true)
                    guard localFailure == nil else { return }
                    if checkCheckout(damage.writes, draft: edit) { showConflict(damaged: true) }
                    refreshNotice = true
                } else if (error as? CocoaError)?.code == .fileReadNoSuchFile {
                    showMissingFile()
                } else if notice.isHidden || refreshNotice {
                    if let rpc = error as? RPCError, rpc.message == String(localized: "Reconnecting…") {
                        showUnavailableFile(rpc.message)
                        return
                    }
                    offerRefresh(String(localized: "Couldn’t check the server file."))
                }
            }
        }
    }

    private func showMissingFile(offerExport: Bool = false) {
        if edit != nil, document != nil {
            // Undo can return to the original bytes. They still need a local copy after deletion.
            document = nil
            updateControls()
            persist(immediate: true)
        }
        guard localFailure == nil else { return }
        let message = edit == nil ? String(localized: "File not found. Showing the last copy.")
            : String(localized: "File not found. Your edits are still here.")
        offerRefresh(message)
        if offerExport, let edit { offerCopies(edit, from: self, reason: message) }
    }

    private func offerRefresh(_ message: String) {
        showNotice(message, action: UIAction(
            title: String(localized: "Try Again"), image: UIImage(systemName: "arrow.clockwise")
        ) { [weak self] _ in self?.checkForChanges() })
        refreshNotice = true
    }

    // Switching branches can leave the bytes and the watch version unchanged.
    // A reader can move to a new checkout only after the user sees that change.
    private func canRefreshReader(with next: WorkspaceDocument, accepting accepted: FileCheckout? = nil) -> Bool {
        let original = document?.writes.checkout
        let current = next.writes.checkout
        if current == original && current != .unavailable { return true }
        if let current, current != .unavailable {
            if accepted == current { return true }
            let previous = original?.name ?? String(localized: "Unknown")
            let message = previous.utf8.elementsEqual(current.name.utf8)
                ? String(localized: "This file moved to a different checkout.")
                : String(localized: "You opened this file on \(previous). The server is now on \(current.name).")
            let open = UIAction(title: String(localized: "Open New Checkout"), image: UIImage(systemName: "arrow.clockwise")) {
                [weak self] _ in
                guard let self, edit == nil, document?.writes.checkout == original, !openingEditor else { return }
                cancelRefresh()
                fileChanged = true
                refreshChangedFile(accepting: current)
            }
            showNotice(message, action: open)
        } else {
            showNotice(String(localized: "Couldn’t verify the checkout. Try again or save a copy."), action: reloadAction)
        }
        refreshNotice = true
        return false
    }

    private func refreshEditor(_ latest: WorkspaceDocument, pending: FileEdits.Draft?) {
        guard let edit else { return }
        let needed = needsRecovery
        let hadCopies = hasSavedCopies
        document = latest
        // An interrupted write may match the draft we reopened, even if the
        // user typed more while the read was in flight.
        let matchesBaseline = edit.matches(latest.text)
        if !latest.truncated, !latest.writes.matches(edit) {
            if localFailure == nil { checkCheckout(latest.writes, draft: edit) }
        } else if latest.contains(edit) || (edit.backup != nil && pending.map(latest.contains) == true) {
            if !matchesBaseline || (needed && !hadCopies) {
                saved(latest, keepingCopies: edit.backup != nil)
                return
            }
        } else if latest.truncated || !matchesBaseline || writeConflict {
            if localFailure == nil { showConflict() }
        }
        updateControls()
        // Undo to the old server text must now keep a local copy.
        if needed != needsRecovery || edit.hasBOM != self.edit?.hasBOM { persist(immediate: true) }
    }

    private struct CodeStyle: Equatable {
        let language: String
        let font: UIFont
        let wraps: Bool
    }
    private typealias PreparedCode = (style: CodeStyle, text: NSAttributedString, lines: [Int]?, width: CGFloat)

    private var codeStyle: CodeStyle? {
        guard edit == nil, !prefersTable, !renderedMarkdown else { return nil }
        let preferences = ReadingPreferences()
        let font = preferences.sizes.codeFont(for: traitCollection.preferredContentSizeCategory)
        return CodeStyle(language: copyLanguage ?? ext, font: font, wraps: preferences.wrapsCode)
    }

    private func read(keepingPosition: Bool = false) {
        guard edit == nil else { return }
        request?.cancel()
        render?.cancel()
        document = nil
        removeTable()
        if !keepingPosition { text.attributedText = nil }
        fetch()
        showLoading()
    }

    // A restored file can start loading while UIKit attaches its navigation stack.
    func prepareFirstRead() {
        guard !resumeEdit, !isViewLoaded, request == nil else { return }
        fetch()
    }

    private func showLoading() {
        navigationItem.pinnedTrailingGroup = nil
        setFileMenu { [weak self] in self?.fileMenu([]) }
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
    }

    private func fetch() {
        // Code can be styled while UIKit is still building the split view.
        // A Markdown preview needs the final width of the pane.
        let style = codeStyle
        request = Task.detached(priority: .userInitiated) { [weak self, files, path, editKey, serverCopy] in
            let recovery = await FileEdits.shared.contains(editKey)
            guard !Task.isCancelled else { return }
            let result: Result<WorkspaceDocument, Error>
            do { result = .success(try await files.read(path, watching: !serverCopy)) }
            catch { result = .failure(error) }
            guard !Task.isCancelled else { return }
            let prepared: PreparedCode?
            if let style, case .success(let file) = result, file.canFormat {
                let (text, lines) = InlineSourceTextView.styleSource(
                    file.text, language: style.language, font: style.font, indexed: false)
                let width = style.wraps ? 0 : await TextColumns.codeWidth(file.text, font: style.font)
                prepared = (style, text, lines, width)
            } else { prepared = nil }
            await self?.finishReading(result, recovery: recovery, prepared: prepared)
        }
    }

    private func finishReading(_ result: Result<WorkspaceDocument, Error>, recovery: Bool, prepared: sending PreparedCode?) {
        guard !Task.isCancelled else { return }
        // A fast reply can beat the first layout. Restoring a passage needs the real pane width.
        if !appeared && (viewIfLoaded?.window == nil || width == 0) {
            preparedRead = { [weak self] in self?.applyRead(result, recovery: recovery, prepared: prepared) }
            viewIfLoaded?.setNeedsLayout()
            return
        }
        applyRead(result, recovery: recovery, prepared: prepared)
    }

    private func applyRead(_ result: Result<WorkspaceDocument, Error>, recovery: Bool, prepared: PreparedCode?) {
        hasRecovery = recovery && !serverCopy && !WorkspaceFiles.isAbsolute(path)
        switch result {
        case .success(let result):
            contentUnavailableConfiguration = nil
            watchStopped = !serverCopy && result.watchVersion == nil
            document = result
            configureReader()
            if let prepared, prepared.style == codeStyle, text.markedTextRange == nil {
                displaySource(result.text, styled: prepared.text, starts: prepared.lines,
                              font: prepared.style.font, codeWidth: prepared.width, markdown: false)
            } else { updateFormatting() }
        case .failure(let error):
            var message = UIContentUnavailableConfiguration.empty()
            readingStatus.text = nil
            message.image = UIImage(systemName: "doc")
            if (error as? CocoaError)?.code == .fileReadNoSuchFile {
                let name = CheckoutPath.folderName(path)
                message.text = String(localized: "File not found")
                message.secondaryText = String(localized: "Check the branch or search for \(visibleApprovalText(name)) in \(visibleApprovalText(checkoutTitle)).")
                message.button.title = String(localized: "Search Files")
                message.buttonProperties.primaryAction = UIAction { [weak self] _ in
                    guard let self, navigationController?.topViewController === self, document == nil, request == nil else { return }
                    navigationController?.pushViewController(FilesViewController(searching: name, in: files), animated: true)
                }
            } else {
                message.text = String(localized: "Couldn’t open as text")
                message.secondaryText = error.localizedDescription
                message.button.title = String(localized: "Open in File Viewer")
                message.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.preview() }
            }
            message.secondaryButton.title = String(localized: "Try Again")
            message.secondaryButtonProperties.primaryAction = UIAction { [weak self] _ in self?.read() }
            contentUnavailableConfiguration = message
            text.attributedText = nil
            setFileAction(editButton)
        }
        request = nil
    }

    private var editButton: UIBarButtonItem? {
        if hasRecovery {
            return UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Draft")) { [weak self] _ in self?.editFile() })
        }
        guard editable != nil else {
            return document?.truncated == false ? UIBarButtonItem(primaryAction: copyAll) : nil
        }
        let edit = UIAction(title: String(localized: "Edit")) { [weak self] _ in self?.editFile() }
        if enclosingWorkspace?.hasHinge == true {
            let button = UIBarButtonItem(image: UIImage(systemName: "pencil"), primaryAction: edit)
            button.accessibilityLabel = edit.title
            button.installDuoButton()
            return button
        }
        return UIBarButtonItem(systemItem: .edit, primaryAction: edit)
    }

    private func preview() {
        AttachmentPreview.presentWorkspaceFile(path, files: files, from: self)
    }

    private func setFileAction(_ action: UIBarButtonItem?) {
        // Leave the whole group to the editor when Save shares the bar with the clock.
        var items = [UIBarButtonItem]()
        if document != nil, edit == nil {
            let find = UIBarButtonItem(systemItem: .search, primaryAction: findAction)
            find.accessibilityIdentifier = "file.find"
            find.accessibilityLabel = String(localized: "Find")
            if enclosingWorkspace?.hasHinge == true { find.installDuoButton() }
            items.append(find)
        }
        if let action { items.append(action) }
        navigationItem.pinnedTrailingGroup = items.isEmpty ? nil : UIBarButtonItemGroup(barButtonItems: items, representativeItem: nil)
    }

    private var machine: String {
        (navigationController as? ThreadTools)?.machineName(for: files.environment) ?? files.environment.name
    }

    private var displayPath: String { editKey.path(in: files.environment.id, cwd: files.cwd) ?? path }

    var destination: String { "\(machine) · \(fileLocation)\n\(files.cwd)\n\(displayPath)" }

    private var checkoutName: String {
        CheckoutPath.folderName(files.cwd)
    }

    private var checkoutTitle: String {
        (navigationController as? ThreadTools)?.checkoutName(rpc: files.rpc, directory: files.cwd) ?? checkoutName
    }

    private var fileStatus: String? {
        if checkingForEdit { return String(localized: "Checking…") }
        if watchStopped { return String(localized: "Not live") }
        return updated == nil ? nil : String(localized: "Updated")
    }

    private var fileLocation: String {
        let path = displayPath
        if WorkspaceFiles.isAbsolute(path) {
            return path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).dropLast().last.map(String.init) ?? checkoutName
        }
        return checkoutTitle
    }

    var fileSubtitle: String {
        let location = fileLocation
        if let fileStatus { return edit == nil ? "\(fileStatus) · \(location)" : "\(location) · \(fileStatus)" }
        return location
    }

    // A system menu can cross the hinge at large text sizes. Keep these actions
    // with the file, including when Duo unfolds with the sheet open.
    private func setFileMenu(_ make: @escaping () -> UIMenu?) {
        if enclosingWorkspace?.hasHinge == true {
            navigationItem.titleMenuProvider = nil
            actionsForSheet = make
            var leading = navigationItem.leftBarButtonItems ?? []
            if !leading.contains(optionsButton) {
                optionsButton.accessibilityLabel = String(localized: "File actions")
                if optionsButton.customView == nil { optionsButton.installDuoButton() }
                leading.append(optionsButton)
                navigationItem.leftBarButtonItems = leading
            }
        } else {
            navigationItem.titleMenuProvider = { _ in make() }
        }
    }

    private func showFileActions(_ menu: UIMenu) {
        let page = FileActionList(title: title)
        let items = menu.children.flatMap { ($0 as? UIMenu)?.children ?? [$0] }
        page.show(items.compactMap { $0 as? UIAction }, in: menu.title) { [weak self] in
            guard let self else { return false }
            return viewIfLoaded?.window != nil && !saving
        }
        presentWorkspaceSheet(page)
    }

    func updateFileContext(onDuo: Bool) {
        if onDuo {
            fileContext.text = [fileStatus, visibleApprovalText(fileIdentity)].compactMap { $0 }.joined(separator: " · ")
        } else {
            let file = displayPath
            fileContext.text = file == title ? nil : visibleApprovalText(file)
        }
        fileContext.isHidden = fileContext.text == nil
    }

    private func updateFileStatus() {
        let copyNotice = canEditDraft && document?.writes.needsHostUpdate == true
            ? String(localized: "Copies only. Update the host for checked saves.") : nil
        if #available(iOS 26, *), let tools = navigationController as? ThreadTools {
            tools.updateMachineSubtitle(self)
        } else if edit != nil || fileStatus != nil {
            readingStatus.text = edit != nil ? [visibleApprovalText(fileIdentity), copyNotice].compactMap { $0 }.joined(separator: "\n")
                : "\(machine) · \(fileSubtitle)"
            return
        }
        if edit != nil { readingStatus.text = copyNotice }
        else if document?.truncated == true { readingStatus.text = String(localized: "Partial file. Open the full file from the menu.") }
        else if table?.limited == true { readingStatus.text = String(localized: "Partial table. Choose Show Source to see more.") }
        else if let unmatchedDiagnostic { readingStatus.text = unmatchedDiagnostic }
        else { readingStatus.text = editable == nil && copyLanguage == nil ? String(localized: "Read only") : nil }
    }

    private func showFileUpdate() {
        updated?.cancel()
        updated = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            guard !Task.isCancelled else { return }
            self?.updated = nil
        }
        UIAccessibility.post(notification: .announcement, argument: String(localized: "Updated from the server."))
    }

    private var reloadAction: UIAction {
        UIAction(title: String(localized: "Reload"), image: UIImage(systemName: "arrow.clockwise")) {
            [weak self] _ in self?.checkForChanges()
        }
    }

    private var fileIdentity: String {
        let location = fileLocation
        let file = displayPath
        if WorkspaceFiles.isAbsolute(file) { return "\(machine) · \(file)" }
        let root = checkoutName
        return location == root ? "\(machine) · \(root)/\(file)" : "\(machine) · \(location) · \(root)/\(file)"
    }

    private var savePolicy: FileEdits.SavePolicy {
        FileEdits.savePolicy(environment: files.environment.id, cwd: files.cwd, path: path)
    }

    @objc private func updateProtection() {
        policy = savePolicy
        updateControls()
    }

    func refreshAgentActivity() {
        guard edit != nil else { return }
        let workspace = (navigationController as? ThreadTools)?.source?.workspace
        let working = workspace?.isWorking(on: path, in: files.cwd) == true
        guard working != agentWorking else { return }
        agentWorking = working
        updateControls()
    }

    private func saveOptions(on page: SettingsList) -> SettingsList.Section {
        let current = savePolicy
        let heading = String(localized: "Save Options")
        if copyOnly {
            let message = document?.writes.needsHostUpdate == true
                ? String(localized: "Update the host to check for agent work before replacing this file. You can still save a copy.")
                : String(localized: "This server can’t safely replace this file. Save a copy instead.")
            return .init(heading, [.init(message, symbol: "lock")])
        }
        if current == .unsupported {
            return .init(heading, [.init(String(localized: "The app cannot match this path to a project. Save a separate copy."), symbol: "lock")])
        }
        if case .protectedFolder(let folder) = current {
            return .init(heading, [.init(String(localized: "This folder protects the original."), detail: folder, symbol: "lock")],
                         footer: String(localized: "Open this project and choose Save Options from a filename."))
        }
        let choose: (FileEdits.SavePolicy) -> Void = { [weak self, weak page] policy in
            guard let self, let page, page.viewIfLoaded?.window != nil, let navigation = page.navigationController,
                  navigation.topViewController === page else { return }
            guard savePolicy == current else {
                page.sections = [saveOptions(on: page)]
                return
            }
            FileEdits.setSavePolicy(policy, environment: files.environment.id, cwd: files.cwd)
            navigation.popViewController(animated: true)
        }
        let scope = visibleApprovalText("\(machine) · \(checkoutTitle)\n\(files.cwd)")
        let checked = SettingsList.Row(String(localized: "Save checked edits"), symbol: current == .checked ? "checkmark" : "doc",
                                       color: .systemBlue) { choose(.checked) }
        let copies = SettingsList.Row(String(localized: "Save copies only"), symbol: current == .copies ? "checkmark" : "lock",
                                      color: .systemBlue) { choose(.copies) }
        let replace = SettingsList.Row(String(localized: "Allow retries and repair"),
                                       symbol: current == .replace ? "checkmark" : "lock.open",
                                       color: .systemBlue) { choose(.replace) }
        return .init(heading, [.init(scope), checked, copies, replace],
                     footer: String(localized: "Applies to all chats in this checkout on this device. Save checks the original first. Use copies if others may edit the file. Repair always asks before replacing a damaged file."))
    }

    private func showSaveOptions() {
        guard let navigationController, navigationController.topViewController === self else { return }
        let page = SettingsList(style: .insetGrouped)
        page.title = title
        page.sections = [saveOptions(on: page)]
        navigationController.pushViewController(page, animated: true)
    }

    private var findAction: UIAction {
        UIAction(title: String(localized: "Find"), image: UIImage(systemName: "magnifyingglass")) {
            [weak self] _ in self?.findInFile()
        }
    }

    private func fileMenu(_ actions: [UIMenuElement]) -> UIMenu {
        let copy = UIAction(title: String(localized: "Copy Path"), subtitle: visibleApprovalText(path),
                            image: UIImage(systemName: "doc.on.doc")) { [path] _ in
            UIPasteboard.general.string = path
        }
        let checkout = files.cwd
        let copyRoot = UIAction(title: String(localized: "Copy checkout path"), subtitle: visibleApprovalText(CheckoutPath.menuPath(checkout)),
                                image: UIImage(systemName: "folder")) { _ in UIPasteboard.general.string = checkout }
        copyRoot.accessibilityValue = visibleApprovalText(checkout)
        var items: [UIMenuElement] = actions + [copyRoot]
        if edit != nil || (!renderedMarkdown && !prefersTable) {
            items.insert(ReadingPreferences.wrappingAction, at: 0)
        }
        if files.environment.permissions.contains("filesystem:write") {
            let allowed = !offersCopy
            items.insert(UIAction(title: String(localized: "Save Options"), subtitle: checkoutName,
                                  image: UIImage(systemName: allowed ? "lock.open" : "lock")) {
                [weak self] _ in self?.showSaveOptions()
            }, at: 0)
        }
        if let close = navigationItem.leftBarButtonItem, close.isHidden, let action = close.primaryAction {
            let exit = UIAction(title: String(localized: "Close tools"), image: action.image) { _ in
                action.performWithSender(nil, target: nil)
            }
            items.insert(exit, at: 0)
        }
        if edit != nil, text.isEditable {
            let replace = UIAction(title: String(localized: "Replace"), image: UIImage(systemName: "arrow.left.arrow.right")) {
                [weak self] _ in self?.search.open(replacing: true)
            }
            let search = UIMenu(options: .displayInline, children: [findAction, replace])
            search.preferredElementSize = .medium
            items.insert(search, at: 0)
        }
        if edit != nil, text.isEditable, let undo = text.undoManager {
            let back = UIAction(title: undo.undoMenuItemTitle, image: UIImage(systemName: "arrow.uturn.backward"),
                                attributes: undo.canUndo ? [] : .disabled) { [weak self] _ in self?.undoEdit() }
            let forward = UIAction(title: undo.redoMenuItemTitle, image: UIImage(systemName: "arrow.uturn.forward"),
                                   attributes: undo.canRedo ? [] : .disabled) { [weak self] _ in self?.redoEdit() }
            let history = UIMenu(options: .displayInline, children: [back, forward])
            history.preferredElementSize = .medium
            let visible = navigationItem.trailingItemGroups.contains(historyGroup) || visibleKeys != nil
            items.insert(history, at: visible ? 1 : 0)
        }
        if edit != nil {
            items.insert(contentsOf: copyActions, at: 0)
            let keep = needsRecovery
            let title = keep ? String(localized: "Keep on iPhone") : String(localized: "Done")
            items.insert(UIAction(title: title, image: UIImage(systemName: keep ? "iphone" : "checkmark")) {
                [weak self] _ in self?.done()
            }, at: 0)
        }
        items.insert(copy, at: 0)
        let branch: String
        if case .git = document?.writes.checkout { branch = document?.writes.checkout.map { " · " + $0.name } ?? "" }
        else { branch = "" }
        return UIMenu(title: visibleApprovalText("\(machine) · \(fileLocation)\(branch)"), children: items)
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content, url.scheme == "t3-file" else { return defaultAction }
        return UIAction { [weak self] _ in self?.openFileLink(url) }
    }

    private func openFileLink(_ url: URL) {
        let link = WorkspaceLink(url)
        guard !link.path.isEmpty else { return }
        let directory = (path as NSString).deletingLastPathComponent
        let target = WorkspaceFiles.isAbsolute(link.path) || directory.isEmpty ? link.path : directory + "/" + link.path
        files.open(path: target, line: link.line, from: self)
    }

    private func revealLine(_ number: Int) {
        text.revealLine(number: number, column: column, countsBytes: ext != "rs")
        // Relative compiler paths can refer to a different file after the shell changes folders.
        guard edit == nil else { return }
        if let column, column.identifier != nil, text.selectedRange.length == 0 {
            unmatchedDiagnostic = String(localized: "No match at \(number):\(column.number). Check the file path.")
            UIAccessibility.post(notification: .announcement, argument: unmatchedDiagnostic)
        } else if unmatchedDiagnostic != nil {
            unmatchedDiagnostic = nil
        } else { return }
        updateFileStatus()
    }

    func follow(_ target: String, line: Int?, column: DiagnosticColumn?, in workspace: WorkspaceFiles) -> Bool {
        guard !serverCopy, !resumeEdit, !openingEditor, !saving, text.markedTextRange == nil,
              workspace.rpc === files.rpc, workspace.environment.id == files.environment.id,
              workspace.environment.permissions.contains("filesystem:read"),
              files.cwd.utf8.elementsEqual(workspace.cwd.utf8),
              path.utf8.elementsEqual(workspace.relativePath(target).utf8) else { return false }
        guard let line else { return true }
        search.close()
        pendingScroll = nil
        self.column = column
        if edit == nil, renderedMarkdown || prefersTable || document == nil || text.textStorage.length == 0 {
            self.line = line
            renderedMarkdown = false
            prefersTable = false
            if document != nil { display() }
            else if isViewLoaded, request == nil { read() }
        } else {
            self.line = nil
            text.stopScrollingAndZooming()
            revealLine(line)
            (navigationController as? ThreadTools)?.activeSource?.workspace?.rememberTool()
        }
        return true
    }

    private func display() {
        configureReader()
        updateFormatting()
    }

    private func showTable(_ content: DelimitedTable.Content) {
        let grid = table ?? DelimitedTable()
        if table == nil {
            search.close()
            text.isHidden = true
            grid.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(grid)
            NSLayoutConstraint.activate([
                grid.leadingAnchor.constraint(equalTo: columns.leadingAnchor),
                grid.trailingAnchor.constraint(equalTo: columns.trailingAnchor),
                grid.topAnchor.constraint(equalTo: columns.topAnchor),
                grid.bottomAnchor.constraint(equalTo: columns.bottomAnchor),
            ])
            grid.openCells(in: self)
            grid.didStop = { [weak self] in
                (self?.navigationController as? ThreadTools)?.activeSource?.workspace?.rememberTool()
                self?.refreshChangedFile()
            }
            table = grid
        }
        grid.show(content, restoring: pendingScroll)
        pendingScroll = nil
        updateFileStatus()
    }

    private func removeTable() {
        guard let table else { return }
        table.removeFromSuperview()
        self.table = nil
        text.isHidden = false
    }

    private func configureReader() {
        guard let document else { return }
        let open = UIAction(
            title: String(localized: "Open or Share File"), image: UIImage(systemName: "square.and.arrow.up")
        ) { [weak self] _ in
            self?.preview()
        }
        var actions = [findAction, open, reloadAction]
        if !document.truncated { actions.insert(copyAll, at: 1) }
        if isTable {
            let toggle = UIAction(title: prefersTable ? String(localized: "Show Source") : String(localized: "Table"),
                                  image: UIImage(systemName: prefersTable ? "doc.text" : "tablecells")) { [weak self] _ in
                guard let self else { return }
                pendingScroll = nil
                prefersTable.toggle()
                display()
            }
            actions.insert(toggle, at: 0)
        }
        if isMarkdown, document.canFormat {
            let toggle = UIAction(
                title: renderedMarkdown ? String(localized: "Show Source") : String(localized: "Show Preview"),
                image: UIImage(systemName: renderedMarkdown ? "chevron.left.forwardslash.chevron.right" : "eye")
            ) { [weak self] _ in
                self?.pendingScroll = nil
                self?.renderedMarkdown.toggle()
                self?.display()
            }
            actions.insert(toggle, at: 0)
        }
        setFileMenu { [weak self] in self?.fileMenu(actions) }
        (navigationController as? ThreadTools)?.updateCloseButton()
        setFileAction(editButton)
        updateFileStatus()
    }

    @objc private func updateFormatting() { format(delayed: false) }

    private func format(delayed: Bool) {
        render?.cancel()
        render = Task { [weak self] in
            if delayed { try? await Task.sleep(for: .milliseconds(150)) }
            guard !Task.isCancelled else { return }
            await self?.formatSource()
        }
    }

    private func formatSource(replacing next: WorkspaceDocument? = nil) async {
        let file = next ?? document
        guard let source = edit?.text ?? file?.text else { return }
        let category = traitCollection.preferredContentSizeCategory
        let sizes = ReadingSizes.current
        let font = sizes.codeFont(for: category, base: 14)
        if prefersTable, edit == nil, let file {
            let content = await DelimitedTable.read(file.text, tsv: ext == "tsv", complete: !file.truncated, font: font)
            guard !Task.isCancelled, edit == nil, prefersTable else { return }
            if let next {
                guard !saving, !openingEditor else { return }
                guard !scrolling else { fileChanged = true; return }
                render?.cancel()
                if refreshNotice { hideNotice() }
                document = next
                configureReader()
                showFileUpdate()
            }
            showTable(content)
            return
        }
        let markdown = edit == nil && renderedMarkdown && file?.canFormat == true
        let indexed = edit != nil && text.hasLineNumbers
        let available = max(1, width)
        let language = copyLanguage ?? ext
        let (styled, starts) = await WorkspaceDocument.format(
            source, markdown: markdown, indexed: indexed, language: language, font: font,
            sizes: sizes, category: category, width: available)
        let codeWidth = markdown || ReadingPreferences().wrapsCode ? 0 : await TextColumns.codeWidth(source, font: font)
        guard !Task.isCancelled, text.markedTextRange == nil else { return }
        if let next {
            guard edit == nil, !saving, !openingEditor else { return }
            // A fling, fold or change of font can start while syntax highlighting runs.
            guard !scrolling, !prefersTable, sizes == ReadingSizes.current,
                  category == traitCollection.preferredContentSizeCategory,
                  markdown == (renderedMarkdown && next.canFormat), !markdown || available == max(1, width)
            else { fileChanged = true; return }
            render?.cancel()
            if refreshNotice { hideNotice() }
            document = next
            configureReader()
        }
        displaySource(source, styled: styled, starts: starts, font: font, codeWidth: codeWidth, markdown: markdown)
        if next != nil { showFileUpdate() }
    }

    private func displaySource(_ source: String, styled: NSAttributedString, starts: [Int]?,
                               font: UIFont, codeWidth: CGFloat, markdown: Bool) {
        if table != nil { removeTable(); updateFileStatus() }
        let replacing = edit == nil && !markdown && !text.text.utf8.elementsEqual(source.utf8)
        text.preservingSourcePosition(replacingWith: replacing ? source : nil) {
            if self.edit != nil || (!self.search.isHidden && self.text.text.utf8.elementsEqual(styled.string.utf8)) {
                self.text.applyCodeStyle(styled)
            } else {
                self.text.attributedText = styled
            }
            if styled.length == 0 { self.text.font = font }
            self.text.showLines(starts, font: font)
            self.columns.fit(codeWidth, margins: self.text.lineMargins)
        }
        if let pendingScroll, document != nil {
            self.pendingScroll = nil
            text.restoreScroll(pendingScroll, line: line)
            line = nil
        } else if let line, document != nil {
            self.line = nil
            revealLine(line)
        }
    }

    private func notifyEditorChanged() {
        (navigationController as? ThreadTools)?.activeSource?.workspace?.rememberTool()
        NotificationCenter.default.post(name: FileRecoveryButton.editorChanged, object: self)
    }

    func resumeIfEditing(path: String, cwd: String) -> Bool {
        guard edit != nil, let stored = editKey.path(in: files.environment.id, cwd: cwd),
              stored.utf8.elementsEqual(path.utf8) else { return false }
        if text.isEditable, viewIfLoaded?.window != nil { text.becomeFirstResponder() }
        else { focusOnReturn = true }
        return true
    }

    // Server previews belong to the editor or comparison that opened them.
    var startsFileVisit: Bool { !serverCopy }

    private var otherEditor: SourceFileViewController? {
        Self.editors.allObjects.first {
            $0 !== self && $0.editKey.machine == editKey.machine && $0.editKey.identity == editKey.identity
        }
    }

    private func editFile() {
        performAction { [weak self] in
            guard let self, edit == nil else { return }
            // A popped editor may still be finishing its last recovery write.
            await otherEditor?.writing?.value
            guard edit == nil, !Self.editors.contains(self) else { return }
            if let other = otherEditor {
                if other.edit != nil, other.files.rpc === files.rpc, !other.saving,
                   let tools = navigationController as? ThreadTools, tools.resume(other, replacing: self) {
                    if tools.topViewController === other, other.text.isEditable, !other.text.becomeFirstResponder() {
                        other.focusOnReturn = true
                    }
                    return
                }
                if document == nil { read() }
                if let tools = navigationController as? ThreadTools,
                   tools.activeSource?.workspace?.offerEditorThread(other, from: self) == true { return }
                throw RPCError(String(localized: "This file is already open for editing."))
            }
            // Reserve the file before reading so two panes cannot claim one draft.
            Self.editors.add(self)
            cancelRefresh()
            updated?.cancel()
            updated = nil
            let progress = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
                // The timer can finish while the main actor is attaching the keyboard.
                guard !Task.isCancelled, let self, openingEditor else { return }
                checkingForEdit = true
            }
            defer {
                progress.cancel()
                checkingForEdit = false
                if edit == nil {
                    Self.editors.remove(self)
                    if document == nil && request == nil { read() }
                }
                refreshChangedFile()
            }
            let recovered: FileEdits.Draft?
            (editKey, recovered) = try await FileEdits.shared.open(editKey)
            guard viewIfLoaded?.window != nil, presentedViewController == nil, request == nil else { return }
            if let recovered {
                // Restore with the final line wraps before presenting the caret.
                let category = traitCollection.preferredContentSizeCategory
                let sizes = ReadingSizes.current
                let font = sizes.codeFont(for: category, base: 14)
                let (styled, starts) = await WorkspaceDocument.format(
                    recovered.text, markdown: false, indexed: false, language: copyLanguage ?? ext,
                    font: font, sizes: sizes, category: category, width: max(1, width))
                let codeWidth = ReadingPreferences().wrapsCode ? 0 : await TextColumns.codeWidth(recovered.text, font: font)
                let offline = await files.rpc.connectedSocketID == nil
                guard viewIfLoaded?.window != nil, presentedViewController == nil, request == nil else { return }
                document = nil
                text.attributedText = styled
                if styled.length == 0 { text.font = font }
                text.showLines(starts, font: font)
                columns.fit(codeWidth, margins: text.lineMargins)
                beginEditing(recovered, offline: offline)
                refreshNotice = true
                checkForChanges()
            } else if editable != nil {
                var offline = true
                if await files.rpc.connectedSocketID != nil {
                    do {
                        let latest = try await files.read(path, watching: true)
                        guard viewIfLoaded?.window != nil, presentedViewController == nil, request == nil else { return }
                        guard canRefreshReader(with: latest) else { return }
                        document = latest
                        guard editable != nil else { display(); return }
                        offline = false
                    } catch {
                        guard !Task.isCancelled, await files.rpc.connectedSocketID == nil else { throw error }
                    }
                }
                guard viewIfLoaded?.window != nil, presentedViewController == nil, request == nil, editable != nil else { return }
                if refreshNotice { hideNotice() }
                beginEditing(nil, offline: offline)
                if offline { checkForChanges() }
            } else {
                read()
            }
        }
    }

    private func beginEditing(_ recovered: FileEdits.Draft?, offline: Bool = false) {
        render?.cancel()
        removeTable()
        readingStatus.text = nil
        let original = editable
        let contents = original?.text ?? ""
        let draft = recovered ?? .init(original: contents, text: contents, checkout: original?.writes.checkout)
        edit = draft
        if let original { edit?.hasBOM = original.writes.hasBOM }
        contentUnavailableConfiguration = nil
        if offline {
            showNotice(offlineMessage)
            offlineNotice = true
        } else if recovered != nil {
            showNotice(recovered?.backup == nil ? String(localized: "Recovered unsaved edits")
                       : String(localized: "Opened local draft and recovery copies."), recovery: true)
        }
        search.close()
        let replace = !text.text.utf8.elementsEqual(draft.text.utf8) || renderedMarkdown
        if recovered == nil, replace || !text.hasLineNumbers {
            let font = ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 14)
            text.preservingReadingPosition(replacingWith: replace && !renderedMarkdown ? draft.text : nil) {
                if replace {
                    self.text.font = font
                    self.text.textColor = .appText
                    self.text.text = draft.text
                }
                let starts = draft.text.utf8.count <= WorkspaceDocument.formattingLimit
                    ? InlineSourceTextView.lines(in: draft.text) : []
                self.text.showLines(starts, font: font)
            }
        }
        let target = original == nil ? nil : line
        let selection = text.editingSelection
        line = nil
        pendingScroll = nil
        configureEditorButtons()
        if text.isEditable { text.becomeFirstResponder() }
        if let position = recovered?.position {
            text.restore(position)
        } else if let target {
            text.revealLine(number: target, column: column, countsBytes: ext != "rs")
        } else if text.isEditable, NSMaxRange(selection) <= text.textStorage.length {
            text.selectedRange = selection
            text.scrollRangeToVisible(selection)
        }
        if recovered == nil { updateFormatting() }
        notifyEditorChanged()
    }

    // On a single screen, only the tool reachable from the chat header can receive code.
    private static func insertionTarget(from reply: UIView) -> (file: SourceFileViewController, workspace: WorkspaceController)? {
        guard let window = reply.window else { return nil }
        var responder: UIResponder? = reply
        while let current = responder {
            if let timeline = current as? TimelineViewController {
                guard let chat = timeline.parent as? ChatController, chat.timeline === timeline,
                      let workspace = chat.workspace, workspace.chat === chat,
                      let tools = chat.threadTools, tools.source === chat,
                      let file = tools.visibleViewController as? SourceFileViewController,
                      file.files.environment.id == chat.environment.id, file.text.isEditable,
                      (tools.isVisible && file.text.window === window) || workspace.hiddenTool != nil
                else { return nil }
                return (file, workspace)
            }
            responder = current.next
        }
        return nil
    }

    static func canInsert(from reply: UIView) -> Bool { insertionTarget(from: reply) != nil }

    private var hasInsertionPoint: Bool { text.markedTextRange == nil && text.selectedTextRange != nil }

    static func insertionAction(from reply: UIView, code: @escaping () -> String?) -> UIAction? {
        guard let file = insertionTarget(from: reply)?.file, file.hasInsertionPoint else { return nil }
        let selection = file.text.selectedRange
        let title = selection.length == 0 ? String(localized: "Insert at cursor") : String(localized: "Replace selection")
        // UIKit clips menu titles after three lines. Keep the destination above long filenames.
        let name = CheckoutPath.folderName(file.displayPath)
        let line = file.text.selectedLine.map { ":\($0)" } ?? ""
        let target = visibleApprovalText("\(file.machine) · \(file.fileLocation)\n\(name)\(line)")
        let action = UIAction(title: title + "\n" + target) { [weak reply, weak file] _ in
            guard let reply, let window = reply.window, let file, let target = insertionTarget(from: reply),
                  target.file === file, file.hasInsertionPoint,
                  file.text.selectedRange == selection, let source = code(), !source.isEmpty else { return }
            if target.workspace.hiddenTool != nil {
                target.workspace.resumeTool()
                // UIKit attaches the compact navigation stack during layout.
                target.workspace.view.layoutIfNeeded()
            }
            guard file.text.window === window, file.text.becomeFirstResponder(),
                  file.text.selectedRange == selection else { return }
            file.text.insertBlock(source)
            file.text.scrollRangeToVisible(file.text.selectedRange)
        }
        action.accessibilityLabel = title + "\n" + visibleApprovalText(file.destination + line)
        return action
    }

    private func configureEditorButtons() {
        updateFileStatus()
        refreshAgentActivity()
        (saveButton.customView as? UIButton)?.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in
            done(self?.copyActions ?? [])
        }])
        copiesButton.accessibilityIdentifier = "file.copies"
        setFileMenu { [weak self] in
            guard let self, !saving else { return nil }
            return fileMenu(editActions())
        }
        (navigationController as? ThreadTools)?.updateCloseButton()
        updateControls()
    }

    private func editActions() -> [UIMenuElement] {
        guard let edit else { return [] }
        var actions: [UIMenuElement] = []
        if text.isEditable, !text.isFirstResponder {
            actions.append(text.showKeyboard)
        }
        if !text.isEditable { actions.append(findAction) }
        if watchStopped { actions.append(reloadAction) }
        if canEditDraft || hasSavedCopies { actions.append(copyAll) }
        if edit.backup != nil {
            actions.append(UIAction(title: String(localized: "Save all copies to Files"),
                                    image: UIImage(systemName: "square.and.arrow.down")) { [weak self] _ in
                guard let self, stillEditing(edit) else { return }
                edit.exportAll(path: path, using: document?.writes, from: self)
            })
        }
        for copy in edit.backupExports {
            actions.append(UIAction(title: copy.title, subtitle: copy.detail,
                                    image: UIImage(systemName: "square.and.arrow.down")) { [weak self] _ in
                guard let self, stillEditing(edit) else { return }
                copy.export(path: path, from: self)
            })
        }
        actions.append(UIAction(title: String(localized: "Compare with server"), image: UIImage(systemName: "plusminus")) {
            [weak self] _ in self?.compare()
        })
        actions.append(UIAction(title: String(localized: "View server file"), image: UIImage(systemName: "doc.text")) {
            [weak self] _ in self?.viewServerFile()
        })
        if needsRecovery && !hasSavedCopies {
            actions.append(UIAction(title: String(localized: "Discard"), image: UIImage(systemName: "trash"),
                                    attributes: .destructive) { [weak self] _ in
                self?.confirmDiscard(edit)
            })
        }
        return actions
    }

    private var copyAll: UIAction {
        UIAction(title: String(localized: "Copy All"), image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
            guard let self else { return }
            if edit != nil {
                UIPasteboard.general.string = text.text
            } else if let document, !document.truncated {
                // The preview can omit Markdown syntax and replace links with attachments.
                UIPasteboard.general.string = document.source
            }
        }
    }

    private var copyActions: [UIAction] {
        guard let edit, !saving else { return [] }
        guard document?.writes.createOnly == true, canEditDraft else { return [exportDraft] }
        let copy = UIAction(title: String(localized: "Save a Copy…"), image: UIImage(systemName: "plus.square.on.square")) {
            [weak self] _ in self?.saveCopy(edit)
        }
        return [copy, exportDraft]
    }

    private var exportDraft: UIAction {
        UIAction(title: String(localized: "Save to Files"), image: UIImage(systemName: "square.and.arrow.down")) {
            [weak self] _ in
            guard let self, let edit else { return }
            edit.exportDraft(path: path, using: document?.writes, from: self)
        }
    }

    private func saveCopy(_ draft: FileEdits.Draft, from source: UIViewController? = nil,
                          writes: FileWriteOptions? = nil, contents: FileCopyViewController.Contents = .draft) {
        guard stillEditing(draft), canEditDraft, let writes = writes ?? document?.writes, writes.createOnly,
              let navigationController, navigationController.topViewController === (source ?? self) else { return }
        let directory = (displayPath as NSString).deletingLastPathComponent
        let page = FileCopyViewController(filename: (displayPath as NSString).lastPathComponent,
                                          files: files, directory: directory, checkout: writes.checkout, contents: contents) {
            [weak self] name, result in
            guard let self, stillEditing(draft), canEditDraft else {
                return .failure(.message(String(localized: "Couldn’t save")))
            }
            let target = directory.isEmpty ? name : directory + "/" + name
            var copy = draft
            if let result { copy.text = result }
            guard let payload = writes.copy(copy, cwd: files.cwd, path: target) else {
                let issue = copy.saveIssue(retainingBOM: writes.hasBOM)
                return .failure(.message(issue ?? String(localized: "Couldn’t save")))
            }
            let unknown = String(localized: "Copy not confirmed. Check the folder before trying again. You can also use Save to Files.")
            do {
                let result = try await files.rpc.call("projects.writeFile", payload)
                guard let created = result["relativePath"].string else { return .failure(.message(unknown)) }
                FilesViewController.didCreateFile(in: files, directory: directory)
                let reader = SourceFileViewController(files: files, path: created, line: nil)
                reader.serverCopy = true
                reader.copyLanguage = ext
                reader.renderedMarkdown = false
                reader.prefersTable = false
                let message = String(localized: "Copy saved: \(created)")
                let status = message + " · " + String(localized: "Read only")
                if let comparison = source as? FileComparisonViewController {
                    reader.loadViewIfNeeded()
                    reader.showNotice(status, recovery: true, action: UIAction(
                        title: String(localized: "Back to comparison"), image: UIImage(systemName: "arrow.backward")
                    ) { [weak comparison, weak reader] _ in
                        guard let comparison, let navigation = reader?.navigationController,
                              navigation.topViewController === reader,
                              navigation.viewControllers.contains(comparison) else { return }
                        navigation.popToViewController(comparison, animated: true)
                    })
                } else { reader.exportResult.text = status }
                UIAccessibility.post(notification: .announcement, argument: message)
                return .success(reader)
            } catch {
                if (error as? RPCError)?.detail["failure"] == "checkout_changed" {
                    return .failure(.message(String(localized: "Couldn’t verify this checkout. No copy was created. Restore the checkout or use Save to Files.")))
                }
                return .failure(FileEditConflict.matches(error) ? .occupied : .message(unknown))
            }
        }
        navigationController.pushViewController(page, animated: true)
    }

    private func viewServerFile() {
        let reader = SourceFileViewController(files: files, path: path, line: nil)
        reader.serverCopy = true
        reader.renderedMarkdown = false
        reader.prefersTable = false
        navigationController?.pushViewController(reader, animated: true)
    }

    private func stillEditing(_ draft: FileEdits.Draft) -> Bool {
        guard let current = edit, !saving else { return false }
        return current.checkout == draft.checkout && current.baseline == draft.baseline && current.backup == draft.backup
            && current.textBackup == draft.textBackup && current.repairBackup == draft.repairBackup
            && current.previousBackups == draft.previousBackups
            && current.text.utf8.elementsEqual(draft.text.utf8)
    }

    private func compare() {
        guard let draft = edit, !saving else { return }
        request?.cancel()
        request = Task { [weak self, files, path] in
            let result: Result<WorkspaceDocument, Error>
            do { result = .success(try await files.read(path, forDraft: true)) }
            catch { result = .failure(error) }
            guard let self, !Task.isCancelled else { return }
            request = nil
            guard stillEditing(draft) else { return }
            switch result {
            case .success(let latest): review(draft, against: latest)
            case .failure(let damage as DamagedFile): reviewDamage(damage, draft: draft)
            case .failure(let error): showSaveError(error, attemptedWrite: false)
            }
        }
    }

    private func review(_ draft: FileEdits.Draft, against latest: WorkspaceDocument) {
        document = latest
        guard !latest.truncated else {
            configureEditorButtons()
            showError(String(localized: "Partial file. Open the full file from the menu."))
            return
        }
        guard checkCheckout(latest.writes, draft: draft) else { return }
        if !draft.needsRecovery(against: latest) { saved(latest); return }
        if latest.contains(draft) {
            saved(latest, keepingCopies: true)
            return
        }
        let changed = !draft.matches(latest.text)
        if changed || writeConflict { showConflict() }
        else { hideNotice() }
        configureEditorButtons()
        guard navigationController?.topViewController === self, viewIfLoaded?.window != nil else { return }
        let merge = FileComparisonViewController.Mode.merge { [weak self] page, merged in
            self?.apply(merged, to: draft, against: latest, from: page)
        }
        let page = FileComparisonViewController(path: path, folder: fileIdentity, checkout: files.cwd,
                                                server: latest.text, draft: draft.text, writes: latest.writes,
                                                mode: canEditDraft && changed ? merge : .inspect)
        page.writeWarning = conflictWarning
        if canEditDraft && latest.writes.createOnly {
            page.saveCopy = { [weak self] page, contents in self?.saveCopy(draft, from: page, contents: contents) }
        }
        navigationController?.pushViewController(page, animated: true)
    }

    private func apply(_ merged: String, to draft: FileEdits.Draft, against latest: WorkspaceDocument,
                       from page: UIViewController) {
        guard stillEditing(draft), canEditDraft, navigationController?.topViewController === page else { return }
        // Commit the local baseline first. The next explicit Save checks that exact version again.
        guard var next = edit else { return }
        next.merge(merged, against: latest.text)
        operation = .local
        updateControls()
        writing?.cancel()
        writing = Task {
            do {
                try await FileEdits.shared.save(next.needsRecovery(against: latest) ? next : nil, for: editKey)
                edit = next
                writeConflict = false
                document = latest
                localFailure = nil
                hideNotice()
                if !merged.utf8.elementsEqual(text.text.utf8) {
                    exportResult.text = nil
                    let range = NSRange(location: 0, length: text.textStorage.length)
                    text.selectedRange = range
                    text.isEditable = true
                    text.insertCode(merged)
                    if !text.text.utf8.elementsEqual(merged.utf8) { text.text = merged }
                    if let position = next.position { text.restore(position) }
                }
                operation = .idle
                configureEditorButtons()
                updateFormatting()
                if navigationController?.topViewController === page {
                    focusOnReturn = true
                    navigationController?.popViewController(animated: true)
                }
            } catch {
                operation = .idle
                updateControls()
                writing = nil
                persist(immediate: true)
                if page.viewIfLoaded?.window != nil { page.reportFailure(error) }
                else { showError(error.localizedDescription) }
                return
            }
            writing = nil
        }
    }

    override var keyCommands: [UIKeyCommand]? {
        var keys = [UIKeyCommand(input: "f", modifierFlags: .command, action: #selector(findInFile))]
        if !search.isHidden {
            keys.append(UIKeyCommand(input: "g", modifierFlags: .command, action: #selector(nextMatch)))
            keys.append(UIKeyCommand(input: "g", modifierFlags: [.command, .shift], action: #selector(previousMatch)))
        }
        if text.isEditable {
            keys.append(UIKeyCommand(input: "f", modifierFlags: [.command, .alternate], action: #selector(replaceInFile)))
        }
        if edit != nil, canEditDraft {
            keys.append(UIKeyCommand(input: "s", modifierFlags: .command, action: #selector(save)))
        }
        return keys
    }

    @objc private func findInFile() {
        guard edit == nil, prefersTable else { search.open(); return }
        prefersTable = false
        display()
        Task { [weak self, render] in
            await render?.value
            guard let self, table == nil, viewIfLoaded?.window != nil else { return }
            search.open()
        }
    }
    @objc private func replaceInFile() { search.open(replacing: true) }
    @objc private func nextMatch() { search.forward() }
    @objc private func previousMatch() { search.back() }

    func textViewDidChange(_ textView: UITextView) {
        guard edit != nil, operation != .local else { return }
        exportResult.text = nil
        text.revealSelectionOnLayout()
        if dismissNoticeOnEdit { hideNotice() }
        edit?.text = textView.text
        updateControls()
        format(delayed: true)
        persist()
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        if needsRecovery { persist() }
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        text.beginReadingScroll(sideways: scrollView === columns)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView === columns { text.setNeedsLayout() }
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        text.beginReadingScroll()
        return true
    }

    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) { text.finishAutomaticScroll() }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { finishedReadingScroll() }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        finishedReadingScroll()
    }

    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) {
        finishedReadingScroll()
    }

    private func finishedReadingScroll() {
        text.rememberReadingPosition()
        rememberToolPosition()
        if needsRecovery { persist() }
        refreshChangedFile()
    }

    private func persist(immediate: Bool = false) {
        guard edit != nil, operation != .local else { return }
        writing?.cancel()
        // Write the first change immediately. Coalesce bursts without postponing
        // recovery indefinitely while someone types. Back and background flush now.
        writing = Task { [weak window = editorWindow] in
            if !immediate { try? await Task.sleep(until: nextWrite, clock: .continuous) }
            guard !Task.isCancelled, edit != nil else { return }
            if let position = text.sourcePosition { edit?.position = position }
            let draft = needsRecovery || operation == .sending ? edit : nil
            nextWrite = .now + .milliseconds(160)
            do {
                try await FileEdits.shared.save(draft, for: editKey)
                guard !Task.isCancelled else { return }
                // A host conflict may have replaced the local warning during this write.
                if let localFailure, noticeAction === localFailure {
                    hideNotice()
                    checkForChanges()
                }
                localFailure = nil
            } catch {
                guard !Task.isCancelled else { return }
                if localFailure == nil { localCopyFailed(error, fallback: window?.rootViewController) }
            }
            writing = nil
        }
    }

    @objc private func flushEdits() {
        cancelRefresh()
        stopWatching()
        persist(immediate: true)
        guard let writing else { return }
        BackgroundSave.run("Save file edits") { await writing.value }
    }

    // Always target the file, even while the replacement field has the keyboard.
    @objc func undoEdit() {
        guard edit != nil, text.isEditable, let undo = text.undoManager, undo.canUndo else { return }
        undo.undo()
    }

    @objc func redoEdit() {
        guard edit != nil, text.isEditable, let undo = text.undoManager, undo.canRedo else { return }
        undo.redo()
    }

    @objc private func historyChanged(_ note: Notification) {
        guard edit != nil, note.object as? UndoManager === text.undoManager else { return }
        updateHistoryButtons()
    }

    private func updateHistoryButtons() {
        let undo = text.isEditable ? text.undoManager : nil
        visibleKeys?.updateHistory(undo)
        guard navigationItem.trailingItemGroups.contains(historyGroup) else { return }
        undoButton.isEnabled = undo?.canUndo == true
        redoButton.isEnabled = undo?.canRedo == true
    }

    private func updateControls() {
        guard edit != nil else { return }
        let button: UIBarButtonItem
        if operation != .sending, hasSavedCopies { button = copiesButton }
        else if operation != .sending, !canEditDraft { button = copyButton }
        else { button = saveButton }
        let wasDone = showsDone
        showsDone = operation != .sending && !needsRecovery
        placeEditorAction(button)
        optionsButton.isEnabled = !saving
        (optionsButton.customView as? UIButton)?.isEnabled = !saving
        button.isEnabled = operation != .local
        button.customView?.isUserInteractionEnabled = !saving
        let enabled = canEditDraft && operation != .local
        if text.isEditable != enabled {
            text.isEditable = enabled
            view.setNeedsLayout()
            search.updateEditing()
            notifyEditorChanged()
        } else if wasDone != showsDone {
            // A quit can follow the first edit or Undo without a background callback.
            (navigationController as? ThreadTools)?.activeSource?.workspace?.rememberTool()
        }
        updateHistoryButtons()
    }

    @objc private func editorAction(_ sender: UIButton, event: UIEvent?) {
        guard showsDone else { save(); return }
        // A fast save can turn this same button into Done between two taps.
        guard event?.touches(for: sender)?.contains(where: { $0.tapCount > 1 }) != true else { return }
        done()
    }

    private func placeEditorAction(_ button: UIBarButtonItem) {
        // The Duo status area shares the bar on the cover and in the trailing pane.
        let compact = view.bounds.width < 560
        let sharesBar = compact && (navigationController as? ThreadTools)?.source?.workspace?.hasHinge == true
        if button === saveButton, let control = button.customView as? UIButton {
            let title: String
            let symbol: String?
            var suffix: String?
            if operation == .sending {
                title = String(localized: "Saving…")
                symbol = compact ? "hourglass" : nil
            } else if showsDone {
                title = String(localized: "Done")
                symbol = "checkmark"
            } else if offersCopy {
                title = String(localized: "Save Copy…")
                let font = UIFont.preferredFont(forTextStyle: .headline, compatibleWith: traitCollection)
                let room = view.bounds.width * (sharesBar ? 0.15 : 0.32)
                symbol = (title as NSString).size(withAttributes: [.font: font]).width > room ? "plus.square.on.square" : nil
            } else {
                let asks = policy == .checked && !checkedSave
                title = asks ? String(localized: "Save…") : String(localized: "Save")
                // The clock leaves less room for a long translation or a large text size.
                let fits = !sharesBar || (title as NSString).size(withAttributes: [
                    .font: UIFont.preferredFont(forTextStyle: .headline, compatibleWith: traitCollection)
                ]).width <= view.bounds.width * 0.15
                symbol = fits ? nil : "square.and.arrow.down"
                if !fits, asks { suffix = "…" }
            }
            // UIKit fades native bar item titles out before replacing them, even during a fast save.
            if control.accessibilityLabel != title || (control.configuration?.image != nil) != (symbol != nil) {
                // Activity can end between touch-down on Save Copy and touch-up.
                if control.isTracking { control.cancelTracking(with: nil) }
                UIView.performWithoutAnimation {
                    var config = control.configuration
                    let inset: CGFloat = suffix != nil ? 5 : symbol == nil ? 10 : 14
                    config?.contentInsets = .init(top: 12, leading: inset, bottom: 12, trailing: inset)
                    config?.title = symbol == nil ? title : suffix
                    config?.image = symbol.flatMap { UIImage(systemName: $0) }
                    control.configuration = config
                    control.accessibilityLabel = title
                    control.accessibilityIdentifier = operation == .sending ? "file.saving" : showsDone ? "file.done" : "file.save"
                    control.accessibilityTraits = operation == .sending ? .staticText : .button
                    // A pinned custom item can keep the checkmark's width when its title changes.
                    control.sizeToFit()
                    control.layoutIfNeeded()
                }
            }
        }
        var groups: [UIBarButtonItemGroup] = []
        if canEditDraft, !compact, visibleKeys == nil { groups.append(historyGroup) }
        let changed = navigationItem.trailingItemGroups != groups
        let pin = navigationItem.pinnedTrailingGroup?.barButtonItems.last !== button
        guard changed || pin else { return }
        UIView.performWithoutAnimation {
            if changed { navigationItem.trailingItemGroups = groups }
            if pin { setFileAction(button) }
        }
        if changed { updateHistoryButtons() }
    }

    private func done() {
        guard !saving else { return }
        text.resignFirstResponder()
        persist(immediate: true)
        Task {
            await writing?.value
            guard edit != nil, !saving, writing == nil else { return }
            guard localFailure == nil else {
                showCopyAlert(String(localized: "Couldn’t keep a local copy. Copy your edits or use Save to Files before leaving."))
                return
            }
            leaveEditor()
        }
    }

    private func leaveEditor() {
        let clean = !needsRecovery && document != nil
        request?.cancel()
        request = nil
        text.resignFirstResponder()
        search.close()
        text.isEditable = false
        text.updateKeyboard()
        Self.editors.remove(self)
        edit = nil
        writeConflict = false
        navigationItem.trailingItemGroups = []
        exportResult.text = nil
        hideNotice()
        operation = .idle
        localFailure = nil
        notifyEditorChanged()
        if clean {
            hasRecovery = false
            display()
            checkForChanges()
        } else {
            read(keepingPosition: true)
        }
    }

    private func discard() {
        operation = .local
        updateControls()
        writing?.cancel()
        writing = Task {
            do {
                try await FileEdits.shared.save(nil, for: editKey)
                writing = nil
                leaveEditor()
            } catch {
                writing = nil
                showError(String(localized: "Couldn’t discard this draft."))
            }
        }
    }

    private func saved(_ latest: WorkspaceDocument, keepingCopies: Bool = false) {
        guard edit != nil else { return }
        document = latest
        writeConflict = false
        edit?.confirm(latest, keepingCopies: keepingCopies)
        operation = .idle
        // The next write must report a failure even if an earlier autosave failed.
        localFailure = nil
        hideNotice()
        updateControls()
        if hasSavedCopies {
            showNotice(String(localized: "Saved on the server. Recovery copies are on this device."),
                       recovery: true, action: reviewCopies)
        }
        persist(immediate: true)
    }

    private func reviewDamage(_ damage: DamagedFile, draft: FileEdits.Draft) {
        document = nil
        guard checkCheckout(damage.writes, draft: draft) else { return }
        showConflict(damaged: true)
        configureEditorButtons()
        guard canEditDraft, navigationController?.topViewController === self, viewIfLoaded?.window != nil else { return }
        let page = FileComparisonViewController(path: path, folder: fileIdentity, checkout: files.cwd,
                                                server: damage.preview, draft: draft.text, writes: damage.writes,
                                                mode: .repair(damage, draft: draft) { [weak self] page in
            self?.confirmRepair(damage, draft: draft, from: page)
        })
        page.writeWarning = conflictWarning
        if damage.writes.createOnly {
            page.saveCopy = { [weak self] page, _ in self?.saveCopy(draft, from: page, writes: damage.writes) }
        }
        navigationController?.pushViewController(page, animated: true)
    }

    private func confirmDiscard(_ draft: FileEdits.Draft) {
        guard needsRecovery, !hasSavedCopies else { return }
        // A late recovery read could change the draft while its exports are on screen.
        request?.cancel()
        request = nil
        let warning = draft.backup == nil ? nil
            : String(localized: "Discarding this draft also deletes its recovery copies on this device. Export any copies you want to keep first.")
        confirm(draft, from: self, question: String(localized: "Discard changes?"), warning: warning,
                action: String(localized: "Discard"), intent: .discard) { $0.discard() }
    }

    private func confirmRepair(_ damage: DamagedFile, draft: FileEdits.Draft, from page: FileComparisonViewController) {
        let workspace = (navigationController as? ThreadTools)?.source?.workspace
        let warningReason = writeWarning(workspace)
        if !damage.writes.exchange || exchangeUnavailable || savePolicy != .replace || warningReason != nil {
            offerCopies(draft, from: page, damage: damage, reason: warningReason)
            return
        }
        if draft.needsBackupSpace(for: damage.bytes, repairing: true) {
            confirmSpace(draft, from: page, damage: damage)
            return
        }
        let question = [String(localized: "Replace the server file with your draft?"), page.previewChanges]
            .compactMap { $0 }.joined(separator: "\n")
        let warning = [String(localized: "This save could overwrite changes made after the file check."),
                       String(localized: "Recovery copies stay on this device after repair.")].joined(separator: " ")
        confirm(draft, from: page, question: question, warning: warning,
                action: String(localized: "Replace"), damage: damage, offerCopy: true) { $0.saveDraft(repair: damage) }
    }

    @objc private func save() {
        guard !saving, canEditDraft else { return }
        let copy = offersCopy
        text.unmarkText()
        guard needsRecovery, let edit else { return }
        text.finishTypingGroup()
        if copy {
            if agentWorking {
                offerCopies(edit, from: self, reason: String(localized: "An agent is working in this checkout."))
            } else if document?.writes.createOnly == true {
                saveCopy(edit)
            } else {
                offerCopies(edit, from: self, reason: String(localized: "Keep your edits"))
            }
            return
        }
        saveDraft(savingOnce: policy == .checked && checkedSave ? editKey : nil)
    }

    private var reviewCopies: UIAction {
        UIAction(title: String(localized: "Review copies"), image: UIImage(systemName: "doc.on.doc")) {
            [weak self] _ in self?.confirmCleanup()
        }
    }

    private func confirmCleanup() {
        guard let draft = edit, let document, hasSavedCopies else { return }
        let warning = String(localized: "The app checks the server again. If it still has your draft, the app deletes the recovery copies on this device. Export any copies you want to keep first.")
        confirm(draft, from: self, question: String(localized: "The server already has your draft."),
                warning: warning, action: String(localized: "Delete Recovery Copies"), intent: .deleteCopies) {
            $0.saveDraft(deletingCopiesMatching: document.bytes)
        }
    }

    private func writeWarning(_ workspace: WorkspaceController?) -> String? {
        guard let workspace, workspace.shellReady else {
            return String(localized: "Couldn’t check for active agents.")
        }
        return workspace.isWorking(on: path, in: files.cwd) ? String(localized: "An agent is working in this checkout.") : nil
    }

    private func confirmSpace(_ draft: FileEdits.Draft, from source: UIViewController, damage: DamagedFile? = nil) {
        let action = String(localized: "Delete earlier backups")
        let warning = String(localized: "There is no room for another backup. Export the copies you need before you delete the earlier backups. The first backup, the latest text and repair backups and your draft will stay on this device.")
        confirm(draft, from: source, question: action, warning: warning, action: action, damage: damage,
                intent: .deleteCopies, offerCopy: true) {
            $0.deleteEarlierBackups()
        }
    }

    private func deleteEarlierBackups() {
        guard var draft = edit, draft.previousBackups != nil, !saving else { return }
        writing?.cancel()
        draft.position = text.sourcePosition ?? draft.position
        draft.clearPreviousBackups()
        operation = .local
        updateControls()
        writing = Task {
            let kept = await keepLocal(draft)
            writing = nil
            guard kept else { return }
            edit = draft
            exportResult.text = nil
            operation = .idle
            updateControls()
            showNotice(String(localized: "Earlier backups deleted. Tap Save to try again."), recovery: true)
        }
    }

    private enum ConfirmationIntent { case write, discard, deleteCopies }

    private func offerCopies(_ draft: FileEdits.Draft, from page: UIViewController, damage: DamagedFile? = nil,
                             reason: String? = nil) {
        // An unconfirmed write clears the document. Retry still needs fresh consent and a checked read.
        let canCheck = !exchangeUnavailable && (document?.writes.exchange ?? (draft.backup != nil))
        if reason == nil, savePolicy == .checked, damage == nil, canCheck {
            confirm(draft, from: page,
                    question: String(localized: "Try saving again?"),
                    warning: String(localized: "The host checks the file and agent activity again. Save a copy if another program might edit the file."),
                    action: String(localized: "Save This File Once"), offerCopy: true) {
                $0.saveDraft(savingOnce: $0.editKey)
            }
            return
        }
        let title = document == nil ? String(localized: "Keep your edits") : String(localized: "Keep the original")
        let upgrade = (damage?.writes ?? document?.writes)?.needsHostUpdate == true
            ? String(localized: "Update the host to check for agent work before replacing this file. You can still save a copy.") : nil
        confirm(draft, from: page, question: reason ?? title, warning: upgrade,
                action: nil, damage: damage, offerCopy: true)
    }

    // A system alert can appear over the chat on Duo. Keep this choice
    // on the file stack so each Files export returns to the same list.
    private func confirm(_ draft: FileEdits.Draft, from source: UIViewController, question: String, warning: String?,
                         action: String?, damage: DamagedFile? = nil, intent: ConfirmationIntent = .write,
                         offerCopy: Bool = false, proceed: ((SourceFileViewController) -> Void)? = nil) {
        guard let navigationController, navigationController.topViewController === source,
              source.viewIfLoaded?.window != nil, stillEditing(draft) else { return }
        let page = SettingsList(style: .plain)
        page.title = title
        var heading = [SettingsList.Row(question, detail: fileIdentity, symbol: action == nil ? "lock" : "exclamationmark.triangle")]
        if let warning { heading.append(.init(warning)) }
        var rows: [SettingsList.Row] = []
        let writes = damage?.writes ?? document?.writes
        let deferWrite = intent == .write && source === self
        if offerCopy, let writes, writes.createOnly {
            rows.append(.init(String(localized: "Save a Copy…"), symbol: "plus.square.on.square",
                              color: .systemBlue, accessory: .disclosure) { [weak self, weak page, weak source] in
                guard let self, let page, let source, let navigation = self.navigationController,
                      navigation.topViewController === page, stillEditing(draft) else { return }
                navigation.popToViewController(source, animated: false)
                saveCopy(draft, from: source, writes: writes)
            })
        }
        if deferWrite {
            rows.append(.init(String(localized: "Keep on iPhone"), symbol: "iphone", color: .systemBlue) {
                [weak self, weak page] in
                guard let self, let page, let navigation = page.navigationController,
                      navigation.topViewController === page, stillEditing(draft) else { return }
                persist(immediate: true)
                offerComparison(String(localized: "Local draft. Compare before saving."))
                navigation.popViewController(animated: true)
            })
        }
        let cancel = intent == .discard ? String(localized: "Keep Editing") : String(localized: "Cancel")
        if !deferWrite {
            rows.append(.init(cancel, color: .systemBlue) { [weak page] in
                guard let page, page.navigationController?.topViewController === page else { return }
                page.navigationController?.popViewController(animated: true)
            })
        }
        let writeIndex = rows.count
        let copies = damage.map(draft.repairExports) ?? draft.backupExports
        if !copies.isEmpty {
            rows.append(.init(String(localized: "Save all copies to Files"), symbol: "square.and.arrow.down",
                              color: .systemBlue) { [weak self, weak page] in
                guard let self, let page, page.navigationController?.topViewController === page, stillEditing(draft) else { return }
                draft.exportAll(path: path, using: writes, damage: damage, from: page)
            })
        }
        for copy in copies {
            rows.append(.init(copy.title, detail: copy.detail, symbol: "square.and.arrow.down", color: .systemBlue) {
                [weak self, weak page] in
                guard let self, let page, page.navigationController?.topViewController === page, stillEditing(draft) else { return }
                copy.export(path: path, from: page)
            })
        }
        let detail = [String(localized: "Draft"), draft.draftExport(using: writes).size].joined(separator: " · ")
        rows.append(.init(String(localized: "Save to Files"), detail: detail,
                          symbol: "square.and.arrow.down", color: .systemBlue) { [weak self, weak page] in
            guard let self, let page, page.navigationController?.topViewController === page, stillEditing(draft) else { return }
            draft.exportDraft(path: path, using: writes, from: page, recovering: damage != nil)
        })
        if let action, let proceed {
            rows.insert(.init(action, detail: destination, color: .systemRed) { [weak self, weak page] in
                guard let self, let page, let navigation = self.navigationController, navigation.topViewController === page,
                      page.viewIfLoaded?.window != nil, stillEditing(draft) else { return }
                UIView.performWithoutAnimation {
                    navigation.popToViewController(self, animated: false)
                    proceed(self)
                    navigation.navigationBar.layoutIfNeeded()
                }
            }, at: deferWrite ? writeIndex : rows.count)
        }
        if intent == .write && !copyOnly && damage?.writes.exchange != false {
            rows.append(.init(String(localized: "Save Options"), detail: checkoutName, symbol: "gearshape",
                              color: .systemBlue, accessory: .disclosure) { [weak self, weak page] in
                guard let self, let page, page.navigationController?.topViewController === page else { return }
                page.tableView.tableHeaderView = nil
                page.sections = [saveOptions(on: page)]
                page.tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .top, animated: false)
            })
        }
        page.sections = [.init(nil, heading + rows)]
        navigationController.pushViewController(page, animated: true)
    }

    private func showInvalidDraft(_ issue: String) {
        operation = .idle
        updateControls()
        showNotice(issue, action: exportDraft)
        dismissNoticeOnEdit = true
    }

    private func keepLocal(_ draft: FileEdits.Draft) async -> Bool {
        do {
            try await FileEdits.shared.save(draft, for: editKey)
            localFailure = nil
            return true
        } catch {
            operation = .idle
            updateControls()
            localCopyFailed(error, fallback: editorWindow?.rootViewController)
            return false
        }
    }

    private func protectEdits() async -> Bool {
        guard let current = edit else { return false }
        writing?.cancel()
        writing = nil
        return await keepLocal(current)
    }

    private func saveDraft(repair: DamagedFile? = nil, deletingCopiesMatching expected: Data? = nil,
                           savingOnce: FileEdits.Key? = nil) {
        guard !saving, var draft = edit, needsRecovery else { return }
        let workspace = (navigationController as? ThreadTools)?.source?.workspace
        if expected != nil {
            guard hasSavedCopies else { return }
            operation = .local
        } else {
            guard canEditDraft else { return }
            if exchangeUnavailable || (repair?.writes ?? document?.writes)?.exchange == false {
                if repair == nil, document?.writes.createOnly == true { saveCopy(draft) }
                else { offerCopies(draft, from: self, damage: repair) }
                return
            }
            if let workspace, workspace.isWorking(on: path, in: files.cwd) {
                offerCopies(draft, from: self, damage: repair, reason: writeWarning(workspace))
                return
            }
            let policy = savePolicy
            if policy != .replace && !(policy == .checked && savingOnce != nil && repair == nil) {
                if policy != .checked, repair == nil, document?.writes.createOnly == true { saveCopy(draft) }
                else { offerCopies(draft, from: self, damage: repair) }
                return
            }
            operation = repair == nil ? .sending : .local
        }
        exportResult.text = nil
        request?.cancel()
        request = nil
        draft.position = text.sourcePosition ?? draft.position
        edit = draft
        updateControls()
        Task {
            guard await protectEdits() else { return }
            await send(draft, repair: repair, deletingCopiesMatching: expected, workspace: workspace, savingOnce: savingOnce)
        }
    }

    private func send(_ draft: FileEdits.Draft, repair: DamagedFile?, deletingCopiesMatching expected: Data?,
                      workspace: WorkspaceController?, savingOnce: FileEdits.Key?) async {
        // Catch invalid drafts even offline. A normal save also checks the BOM on the fresh read.
        if let issue = draft.saveIssue(retainingBOM: repair?.writes.hasBOM == true) {
            showInvalidDraft(issue)
            return
        }
        var attemptedWrite = false
        do {
            let payload: JSON
            let original: Data
            let writes: FileWriteOptions
            if let repair {
                guard checkCheckout(repair.writes, draft: draft) else { return }
                payload = repair.replacement(draft, cwd: files.cwd, path: path)
                original = repair.bytes
                writes = repair.writes
            } else {
                let latest = try await files.read(path, forDraft: true)
                let warning = writeWarning(workspace)
                switch latest.save(draft, cwd: files.cwd, path: path, agentWorking: warning != nil,
                                   deletingCopiesMatching: expected) {
                case .current:
                    saved(latest)
                    return
                case .copies:
                    saved(latest, keepingCopies: true)
                    if hasSavedCopies { confirmCleanup() }
                    return
                case .review:
                    operation = .idle
                    if expected != nil { cleanupBlocked(latest) }
                    else if let edit { review(edit, against: latest) }
                    return
                case .protected:
                    document = latest
                    operation = .idle
                    updateControls()
                    if let edit { offerCopies(edit, from: self, reason: warning) }
                    return
                case .invalid(let issue):
                    showInvalidDraft(issue)
                    return
                case .write(let write):
                    document = latest
                    payload = write
                    original = latest.bytes
                    writes = latest.writes
                }
            }
            guard var current = edit else { return }
            if try current.keepBackup(original, repairing: repair != nil) {
                edit = current
                guard await protectEdits() else { return }
            }
            // Another agent can start while the local backup is being written.
            if let warning = writeWarning(workspace) {
                operation = .idle
                updateControls()
                if let edit { offerCopies(edit, from: self, damage: repair, reason: warning) }
                return
            }
            attemptedWrite = true
            _ = try await files.rpc.callWithOrigin("projects.writeFile", payload, savingOnce: savingOnce)
            saved(WorkspaceDocument(saved: draft.text, using: writes), keepingCopies: repair != nil || draft.backup != nil)
        } catch let error as FileEdits.OriginalProtected {
            showError(error.localizedDescription)
        } catch is FileEdits.BackupLimitReached {
            operation = .idle
            updateControls()
            if let edit { confirmSpace(edit, from: self, damage: repair) }
        } catch let damage as DamagedFile {
            operation = .idle
            if expected != nil { cleanupBlocked(nil) }
            else if let edit { reviewDamage(damage, draft: edit) }
        } catch let error as RPCError where error.detail["failure"] == "checkout_changed" {
            operation = .idle
            updateControls()
            showNotice(String(localized: "Couldn’t verify this checkout. Your edits are still here."), action: UIAction(
                title: String(localized: "Check again"), image: UIImage(systemName: "arrow.clockwise")
            ) { [weak self] _ in self?.checkForChanges() })
        } catch let error as RPCError where error.detail["failure"] == "checkout_busy" {
            operation = .idle
            updateControls()
            if let edit {
                offerCopies(edit, from: self, damage: repair,
                            reason: String(localized: "Couldn’t confirm the checkout is idle. Try again or save a copy."))
            }
        } catch let error as RPCError where error.detail["operation"] == "exchange-file" {
            exchangeUnavailable = true
            operation = .idle
            updateControls()
            if let edit {
                offerCopies(edit, from: self, damage: repair,
                            reason: String(localized: "This server can’t safely replace this file. Save a copy instead."))
            }
        } catch {
            if attemptedWrite { document = nil }
            operation = .idle
            updateControls()
            if FileEditConflict.matches(error) {
                if attemptedWrite { writeConflict = true }
                showConflict()
                compare()
            } else {
                showSaveError(error, attemptedWrite: attemptedWrite)
            }
        }
    }

    private func showSaveError(_ error: Error, attemptedWrite: Bool) {
        if !attemptedWrite, (error as? CocoaError)?.code == .fileReadNoSuchFile {
            showMissingFile(offerExport: true)
            return
        }
        let uncertain = attemptedWrite || edit?.backup != nil
        let message = WorkspaceDocument.saveFailure(error, attemptedWrite: uncertain)
        if !uncertain, let rpc = error as? RPCError, rpc.detail == .null, rpc.message == String(localized: "Reconnecting…") {
            showError(message)
            offlineNotice = true
            refreshNotice = true
            return
        }
        guard let rpc = error as? RPCError, rpc.detail["cwd"].string != nil else { showError(message); return }
        showNotice(message, action: UIAction(title: String(localized: "Details"), image: UIImage(systemName: "info.circle")) {
            [weak self] _ in
            self?.hideNotice()
            self?.reportFailure(error)
        })
    }

    private func localCopyFailed(_ error: Error, fallback: UIViewController?) {
        // FileEdits rejects late writes after machine removal. Never offer that file on the signed-out screen.
        if case WorkspaceError.unavailable = error, viewIfLoaded?.window == nil { return }
        defer { localFailure = noticeAction }
        if hasSavedCopies {
            showNotice(String(localized: "The server has your draft. Couldn’t update the local copy."), action: reviewCopies)
            return
        }
        showNotice(String(localized: "Couldn’t save"))
        showCopyAlert(String(localized: "Couldn’t keep a local copy. Copy your edits or use Save to Files before leaving."),
                      fallback: fallback)
    }

    private func hideNotice() {
        offlineNotice = false
        refreshNotice = false
        dismissNoticeOnEdit = false
        notice.isHidden = true
        noNotice.isActive = true
    }

    private func showNotice(_ message: String, recovery: Bool = false, action: UIAction? = nil) {
        offlineNotice = false
        refreshNotice = false
        dismissNoticeOnEdit = recovery
        var config = UIButton.Configuration.plain()
        let label = edit?.backup == nil ? message : "\(fileIdentity)\n\(message)"
        config.title = label
        config.subtitle = action?.title
        let action = action ?? UIAction(title: String(localized: "Dismiss"), image: UIImage(systemName: "xmark")) {
            [weak self] _ in self?.hideNotice()
        }
        config.contentInsets = .init(top: 12, leading: 10, bottom: 12, trailing: 10)
        config.titleLineBreakMode = .byWordWrapping
        config.image = action.image
        config.imagePadding = 10
        config.baseForegroundColor = recovery ? .secondaryLabel : .warningInk
        notice.configuration = config
        notice.accessibilityLabel = label
        notice.accessibilityValue = action.title
        notice.accessibilityUserInputLabels = [action.title, message]
        if let noticeAction { notice.removeAction(noticeAction, for: .touchUpInside) }
        noticeAction = action
        notice.addAction(action, for: .touchUpInside)
        noNotice.isActive = false
        notice.isHidden = false
    }

    private func cleanupBlocked(_ latest: WorkspaceDocument?) {
        document = latest
        updateControls()
        if let latest, let edit, !latest.truncated, !checkCheckout(latest.writes, draft: edit) { return }
        let message = String(localized: "The server file changed. All recovery copies are still on this device.")
        if hasSavedCopies { showNotice(message, action: reviewCopies) }
        else { offerComparison(message) }
    }

    @discardableResult
    private func checkCheckout(_ writes: FileWriteOptions, draft: FileEdits.Draft) -> Bool {
        if writes.matches(draft) { return true }
        operation = .idle
        updateControls()
        let retry = UIAction(title: String(localized: "Try Again"), image: UIImage(systemName: "arrow.clockwise")) {
            [weak self] _ in self?.checkForChanges()
        }
        if let current = writes.checkout, current != .unavailable {
            if let expected = draft.checkout, expected != .unavailable {
                let message = expected.name.utf8.elementsEqual(current.name.utf8)
                    ? String(localized: "This file is in a different checkout. Restore the original checkout, then tap Save.")
                    : String(localized: "This draft is for \(expected.name). The file is on \(current.name). Switch back, then tap Save.")
                showNotice(message, action: retry)
            } else {
                // A draft from an older host has no branch to restore. Only the user can bind it.
                let use = UIAction(title: String(localized: "Use This Checkout"), image: UIImage(systemName: "checkmark")) {
                    [weak self, previous = draft.checkout] _ in
                    guard let self, !saving, edit != nil, edit?.checkout == previous else { return }
                    edit?.checkout = current
                    persist(immediate: true)
                    hideNotice()
                    updateControls()
                    checkForChanges()
                }
                showNotice(String(localized: "This draft has no saved checkout. Use \(current.name) for this draft?"), action: use)
            }
        } else {
            showNotice(String(localized: "Couldn’t verify the checkout. Try again or save a copy."), action: retry)
        }
        refreshNotice = true
        return false
    }

    private var conflictWarning: String? {
        writeConflict ? String(localized: "Save stopped. The server file may contain part of your edit. Check it before saving again.") : nil
    }

    private func showConflict(damaged: Bool = false) {
        let message = damaged
            ? String(localized: "The server file contains unreadable bytes. Your draft is still here.")
            : String(localized: "The file changed on the server. Your edits are still here.")
        offerComparison(conflictWarning ?? message)
        refreshNotice = true
    }

    private func offerComparison(_ message: String) {
        showNotice(message, action: UIAction(title: String(localized: "Compare with server"), image: UIImage(systemName: "plusminus")) {
            [weak self] _ in self?.compare()
        })
    }

    private func showError(_ message: String) {
        operation = .idle
        updateControls()
        showNotice(message)
    }

    private func showCopyAlert(_ message: String, fallback: UIViewController? = nil) {
        // A disk error can arrive after Back has already removed this file.
        guard let presenter = viewIfLoaded?.window != nil ? self : fallback?.frontController,
              presenter.presentedViewController == nil else { return }
        let alert = presenter.paneAlert(title: String(localized: "Couldn’t save"), message: message)
        alert.addAction(UIAlertAction(title: String(localized: "Copy All"), style: .default) { [contents = text.text] _ in
            UIPasteboard.general.string = contents
        })
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        presenter.present(alert, animated: true)
    }
}
