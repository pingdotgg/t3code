import UIKit

struct WorkspaceDocument {
    static let bom = Data("\u{feff}".utf8)
    let text: String
    let truncated: Bool
    private let hasBOM: Bool
    var source: String { hasBOM ? "\u{feff}" + text : text }
    static let formattingLimit = 256 * 1024
    var canFormat: Bool { text.utf8.count <= Self.formattingLimit }

    init(_ json: JSON) throws {
        // A missing file comes back with the same bytes as an empty one.
        if json["exists"] == false { throw CocoaError(.fileReadNoSuchFile) }
        guard let text = json["contents"].string else { throw CocoaError(.fileReadCorruptFile) }
        self.text = text
        truncated = json["truncated"].bool != false
        // The host decodes away one UTF-8 BOM but reports the original byte count.
        let length = json["byteLength"].int
        hasBOM = !truncated && length == text.utf8.count + Self.bom.count
        guard truncated || hasBOM || length == text.utf8.count else { throw CocoaError(.fileReadCorruptFile) }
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

extension WorkspaceFiles {
    func read(_ path: String) async throws -> WorkspaceDocument {
        let result = try await rpc.call("projects.readFile", ["cwd": .string(cwd), "relativePath": .string(path), "allowMissing": true])
        return try WorkspaceDocument(result)
    }
}

final class SourceFileViewController: UIViewController, UITextViewDelegate {
    private let files: WorkspaceFiles
    private let path: String
    private var line: Int?
    private var pendingScroll: SourceScroll?
    private var column: DiagnosticColumn?
    private var unmatchedDiagnostic: String?
    let text = InlineSourceTextView()
    private lazy var columns = TextColumns(text)
    private lazy var search = ToolFindBar(text: text)
    private lazy var searchHeight = search.heightAnchor.constraint(equalToConstant: 0)
    private var document: WorkspaceDocument? {
        didSet { unmatchedDiagnostic = nil }
    }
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
        didSet { preparedRead = nil }
    }
    private var connection: Task<Void, Never>?
    private var updated: Task<Void, Never>? {
        didSet { if (updated == nil) != (oldValue == nil) { updateFileStatus() } }
    }
    // Hold a change until the reader stops scrolling.
    private var needsRefresh = false
    private var refresh: Task<Void, Never>?
    private var appeared = false
    private var render: Task<Void, Never>?
    private let readingStatus = promptLabel("", style: .footnote)
    private let fileContext = UILabel()
    private var actionsForSheet: (() -> UIMenu?)?
    private lazy var optionsButton = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), primaryAction:
        UIAction(title: String(localized: "File actions")) { [weak self] _ in
            guard let self, let menu = actionsForSheet?() else { return }
            showFileActions(menu)
        })
    private let notice = UIButton(type: .system)
    private lazy var noNotice = notice.heightAnchor.constraint(equalToConstant: 0)
    private var noticeAction: UIAction?

    var recentFilePath: String { path }
    var restorationLocation: (directory: String, path: String) { (files.cwd, path) }
    var readingLocation: (line: Int?, scroll: SourceScroll?) {
        if line != nil || pendingScroll != nil { return (line, pendingScroll) }
        if prefersTable { return (nil, table?.readingLocation) }
        var location = text.readingLocation
        if renderedMarkdown, document?.canFormat == true { location.scroll?.view = .markdown }
        return location
    }

    private var ext: String { (path as NSString).pathExtension.lowercased() }
    private var isMarkdown: Bool { ["md", "markdown", "mdown"].contains(ext) }
    private var isTable: Bool { ext == "csv" || ext == "tsv" }

    init(files: WorkspaceFiles, path: String, line: Int?, column: DiagnosticColumn? = nil, scroll: SourceScroll? = nil) {
        self.files = files
        self.path = path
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
        let status = UIStackView(arrangedSubviews: [fileContext, readingStatus])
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
        search.onReveal = { [weak self] in self?.rememberToolPosition() }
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
            columns.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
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
        for name in [ReadingSizes.didChange, ReadingPreferences.wrappingChanged] {
            NotificationCenter.default.addObserver(self, selector: #selector(updateFormatting), name: name, object: nil)
        }
        NotificationCenter.default.addObserver(self, selector: #selector(checkForChanges),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
        if request != nil { showLoading() } else { read() }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        columns.navigation = navigationController
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        connection?.cancel()
        connection = Task { [weak self, rpc = files.rpc, appeared] in
            var check = appeared
            for await status in await rpc.statusUpdates(connect: false) {
                guard !Task.isCancelled, let self else { return }
                if status == .connected {
                    hideNotice()
                    if check { checkForChanges() }
                } else if case .disconnected = status, document != nil {
                    showNotice(String(localized: "Offline. Showing the last copy."))
                }
                check = true
            }
        }
        appeared = true
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        connection?.cancel()
        connection = nil
        refresh?.cancel()
        refresh = nil
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let size = view.safeAreaLayoutGuide.layoutFrame.insetBy(dx: 8, dy: 0).size
        searchHeight.constant = search.isHidden ? 0 : search.sizeThatFits(size).height
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        text.finishAutomaticScroll()
        let available = floor(columns.bounds.width - text.textContainerInset.left - text.textContainerInset.right - 10)
        if available > 0, width != available {
            width = available
            if renderedMarkdown { updateFormatting() }
        }
        if let preparedRead, available > 0, view.window != nil {
            self.preparedRead = nil
            preparedRead()
        }
    }

    @objc private func checkForChanges() {
        guard viewIfLoaded?.window != nil else { return }
        needsRefresh = true
        refreshIfIdle()
    }

    private func refreshIfIdle() {
        guard needsRefresh, refresh == nil, request == nil, viewIfLoaded?.window != nil, !scrolling else { return }
        needsRefresh = false
        guard document != nil else { read(keepingPosition: true); return }
        refresh = Task { [weak self, files, path] in
            defer {
                if !Task.isCancelled, let self {
                    refresh = nil
                    refreshIfIdle()
                }
            }
            do {
                let latest = try await files.read(path)
                guard let self, !Task.isCancelled, let previous = document else { return }
                hideNotice()
                if !previous.text.utf8.elementsEqual(latest.text.utf8) || previous.truncated != latest.truncated {
                    await formatSource(replacing: latest)
                } else { document = latest }
            } catch {
                guard let self, !Task.isCancelled else { return }
                let missing = (error as? CocoaError)?.code == .fileReadNoSuchFile
                showNotice(missing ? String(localized: "File not found. Showing the last copy.")
                           : String(localized: "Couldn’t check the server file."), action: reloadAction)
            }
        }
    }

    private struct CodeStyle: Equatable {
        let language: String
        let font: UIFont
        let wraps: Bool
    }
    private typealias PreparedCode = (style: CodeStyle, text: NSAttributedString, lines: [Int]?, width: CGFloat)

    private var codeStyle: CodeStyle? {
        guard !prefersTable, !renderedMarkdown else { return nil }
        let preferences = ReadingPreferences()
        let font = preferences.sizes.codeFont(for: traitCollection.preferredContentSizeCategory)
        return CodeStyle(language: ext, font: font, wraps: preferences.wrapsCode)
    }

    private func read(keepingPosition: Bool = false) {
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
        guard !isViewLoaded, request == nil else { return }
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
        request = Task.detached(priority: .userInitiated) { [weak self, files, path] in
            let result: Result<WorkspaceDocument, Error>
            do { result = .success(try await files.read(path)) }
            catch { result = .failure(error) }
            guard !Task.isCancelled else { return }
            let prepared: PreparedCode?
            if let style, case .success(let file) = result, file.canFormat {
                let (text, lines) = InlineSourceTextView.styleSource(
                    file.text, language: style.language, font: style.font, indexed: false)
                let width = style.wraps ? 0 : await TextColumns.codeWidth(file.text, font: style.font)
                prepared = (style, text, lines, width)
            } else { prepared = nil }
            await self?.finishReading(result, prepared: prepared)
        }
    }

    private func finishReading(_ result: Result<WorkspaceDocument, Error>, prepared: sending PreparedCode?) {
        guard !Task.isCancelled else { return }
        // A fast reply can beat the first layout. Restoring a passage needs the real pane width.
        if !appeared && (viewIfLoaded?.window == nil || width == 0) {
            preparedRead = { [weak self] in self?.applyRead(result, prepared: prepared) }
            viewIfLoaded?.setNeedsLayout()
            return
        }
        applyRead(result, prepared: prepared)
    }

    private func applyRead(_ result: Result<WorkspaceDocument, Error>, prepared: PreparedCode?) {
        switch result {
        case .success(let result):
            contentUnavailableConfiguration = nil
            document = result
            configureReader()
            if let prepared, prepared.style == codeStyle {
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
            updateFindButton()
        }
        request = nil
        refreshIfIdle()
    }

    private func preview() {
        AttachmentPreview.presentWorkspaceFile(path, files: files, from: self)
    }

    private func updateFindButton() {
        guard document != nil else { navigationItem.pinnedTrailingGroup = nil; return }
        let find = UIBarButtonItem(systemItem: .search, primaryAction: findAction)
        find.accessibilityIdentifier = "file.find"
        find.accessibilityLabel = String(localized: "Find")
        if enclosingWorkspace?.hasHinge == true { find.installDuoButton() }
        navigationItem.pinnedTrailingGroup = UIBarButtonItemGroup(barButtonItems: [find], representativeItem: nil)
    }

    private var machine: String {
        (navigationController as? ThreadTools)?.machineName(for: files.environment) ?? files.environment.name
    }

    private var checkoutName: String { CheckoutPath.folderName(files.cwd) }

    private var checkoutTitle: String {
        (navigationController as? ThreadTools)?.checkoutName(rpc: files.rpc, directory: files.cwd) ?? checkoutName
    }

    private var fileStatus: String? { updated == nil ? nil : String(localized: "Updated") }

    private var fileLocation: String {
        if WorkspaceFiles.isAbsolute(path) {
            return path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).dropLast().last.map(String.init) ?? checkoutName
        }
        return checkoutTitle
    }

    var fileSubtitle: String { [fileStatus, fileLocation].compactMap { $0 }.joined(separator: " · ") }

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
            return viewIfLoaded?.window != nil
        }
        presentWorkspaceSheet(page)
    }

    func updateFileContext(onDuo: Bool) {
        if onDuo {
            fileContext.text = [fileStatus, visibleApprovalText(fileIdentity)].compactMap { $0 }.joined(separator: " · ")
        } else {
            fileContext.text = path == title ? nil : visibleApprovalText(path)
        }
        fileContext.isHidden = fileContext.text == nil
    }

    private func updateFileStatus() {
        if #available(iOS 26, *), let tools = navigationController as? ThreadTools {
            tools.updateMachineSubtitle(self)
        } else if fileStatus != nil {
            readingStatus.text = "\(machine) · \(fileSubtitle)"
            return
        }
        if document?.truncated == true { readingStatus.text = String(localized: "Partial file. Open the full file from the menu.") }
        else if table?.limited == true { readingStatus.text = String(localized: "Partial table. Choose Show Source to see more.") }
        else { readingStatus.text = unmatchedDiagnostic }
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
        if WorkspaceFiles.isAbsolute(path) { return "\(machine) · \(path)" }
        let root = checkoutName
        return fileLocation == root ? "\(machine) · \(root)/\(path)" : "\(machine) · \(fileLocation) · \(root)/\(path)"
    }

    private var findAction: UIAction {
        UIAction(title: String(localized: "Find"), image: UIImage(systemName: "magnifyingglass")) {
            [weak self] _ in self?.findInFile()
        }
    }

    private var copyAll: UIAction {
        UIAction(title: String(localized: "Copy All"), image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
            // The preview can omit Markdown syntax and replace links with attachments.
            guard let document = self?.document, !document.truncated else { return }
            UIPasteboard.general.string = document.source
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
        var items: [UIMenuElement] = [copy] + actions + [copyRoot]
        if !renderedMarkdown && !prefersTable { items.insert(ReadingPreferences.wrappingAction, at: 1) }
        if let close = navigationItem.leftBarButtonItem, close.isHidden, let action = close.primaryAction {
            items.insert(UIAction(title: String(localized: "Close tools"), image: action.image) { _ in
                action.performWithSender(nil, target: nil)
            }, at: 1)
        }
        return UIMenu(title: visibleApprovalText("\(machine) · \(fileLocation)"), children: items)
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
        if let column, column.identifier != nil, text.selectedRange.length == 0 {
            unmatchedDiagnostic = String(localized: "No match at \(number):\(column.number). Check the file path.")
            UIAccessibility.post(notification: .announcement, argument: unmatchedDiagnostic)
        } else if unmatchedDiagnostic != nil {
            unmatchedDiagnostic = nil
        } else { return }
        updateFileStatus()
    }

    func follow(_ target: String, line: Int?, column: DiagnosticColumn?, in workspace: WorkspaceFiles) -> Bool {
        guard workspace.rpc === files.rpc, workspace.environment.id == files.environment.id,
              workspace.environment.permissions.contains("filesystem:read"),
              files.cwd.utf8.elementsEqual(workspace.cwd.utf8),
              path.utf8.elementsEqual(workspace.relativePath(target).utf8) else { return false }
        guard let line else { return true }
        search.close()
        pendingScroll = nil
        self.column = column
        if renderedMarkdown || prefersTable || document == nil || text.textStorage.length == 0 {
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
                self?.refreshIfIdle()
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
        updateFindButton()
        updateFileStatus()
    }

    @objc private func updateFormatting() {
        render?.cancel()
        render = Task { [weak self] in
            guard !Task.isCancelled else { return }
            await self?.formatSource()
        }
    }

    private func formatSource(replacing next: WorkspaceDocument? = nil) async {
        guard let file = next ?? document else { return }
        let category = traitCollection.preferredContentSizeCategory
        let sizes = ReadingSizes.current
        let font = sizes.codeFont(for: category, base: 14)
        if prefersTable {
            let content = await DelimitedTable.read(file.text, tsv: ext == "tsv", complete: !file.truncated, font: font)
            guard !Task.isCancelled, prefersTable else { return }
            if let next {
                guard !scrolling else { needsRefresh = true; return }
                render?.cancel()
                document = next
                configureReader()
                showFileUpdate()
            }
            showTable(content)
            return
        }
        let markdown = renderedMarkdown && file.canFormat
        let available = max(1, width)
        let (styled, starts) = await WorkspaceDocument.format(
            file.text, markdown: markdown, indexed: false, language: ext, font: font,
            sizes: sizes, category: category, width: available)
        let codeWidth = markdown || ReadingPreferences().wrapsCode ? 0 : await TextColumns.codeWidth(file.text, font: font)
        guard !Task.isCancelled else { return }
        if let next {
            // A fling, fold or change of font can start while syntax highlighting runs.
            guard !scrolling, !prefersTable, sizes == ReadingSizes.current,
                  category == traitCollection.preferredContentSizeCategory,
                  markdown == (renderedMarkdown && next.canFormat), !markdown || available == max(1, width)
            else { needsRefresh = true; return }
            render?.cancel()
            document = next
            configureReader()
        }
        displaySource(file.text, styled: styled, starts: starts, font: font, codeWidth: codeWidth, markdown: markdown)
        if next != nil { showFileUpdate() }
    }

    private func displaySource(_ source: String, styled: NSAttributedString, starts: [Int]?,
                               font: UIFont, codeWidth: CGFloat, markdown: Bool) {
        if table != nil { removeTable(); updateFileStatus() }
        let replacing = !markdown && !text.text.utf8.elementsEqual(source.utf8)
        text.preservingSourcePosition(replacingWith: replacing ? source : nil) {
            if !self.search.isHidden, self.text.text.utf8.elementsEqual(styled.string.utf8) {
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

    override var keyCommands: [UIKeyCommand]? {
        var keys = [UIKeyCommand(input: "f", modifierFlags: .command, action: #selector(findInFile))]
        if !search.isHidden {
            keys.append(UIKeyCommand(input: "g", modifierFlags: .command, action: #selector(nextMatch)))
            keys.append(UIKeyCommand(input: "g", modifierFlags: [.command, .shift], action: #selector(previousMatch)))
        }
        return keys
    }

    @objc private func findInFile() {
        guard prefersTable else { search.open(); return }
        prefersTable = false
        display()
        Task { [weak self, render] in
            await render?.value
            guard let self, table == nil, viewIfLoaded?.window != nil else { return }
            search.open()
        }
    }
    @objc private func nextMatch() { search.forward() }
    @objc private func previousMatch() { search.back() }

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
        refreshIfIdle()
    }

    private func hideNotice() {
        notice.isHidden = true
        noNotice.isActive = true
    }

    private func showNotice(_ message: String, action: UIAction? = nil) {
        var config = UIButton.Configuration.plain()
        config.title = message
        config.subtitle = action?.title
        let action = action ?? UIAction(title: String(localized: "Dismiss"), image: UIImage(systemName: "xmark")) {
            [weak self] _ in self?.hideNotice()
        }
        config.contentInsets = .init(top: 12, leading: 10, bottom: 12, trailing: 10)
        config.titleLineBreakMode = .byWordWrapping
        config.image = action.image
        config.imagePadding = 10
        config.baseForegroundColor = .warningInk
        notice.configuration = config
        notice.accessibilityLabel = message
        notice.accessibilityValue = action.title
        if let noticeAction { notice.removeAction(noticeAction, for: .touchUpInside) }
        noticeAction = action
        notice.addAction(action, for: .touchUpInside)
        noNotice.isActive = false
        notice.isHidden = false
    }
}
