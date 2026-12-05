import UIKit

extension WorkspaceController {
    func checkSharedItems() {
        guard SharedItemsController.available, viewIfLoaded?.window != nil,
              ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        if let sharedItems { sharedItems.reload(); return }
        guard presentedViewController == nil || presentedViewController === sideChat?.navigationController else { return }
        Task { [weak self] in
            guard let ids = try? await SharedItemsController.pending(), let self, viewIfLoaded?.window != nil,
                  let id = ids.first(where: { !self.seenShares.contains($0) }), sharedItems == nil,
                  presentedViewController == nil || presentedViewController === sideChat?.navigationController else { return }
            showSharedItems(start: id)
        }
    }

    func showSharedItems(start: UUID? = nil) {
        if let sharedItems {
            if let start { sharedItems.reload(start: start) }
            return
        }
        let page = SharedItemsController(workspace: self, start: start)
        sharedItems = page
        let nav = UINavigationController(rootViewController: page)
        nav.sheetPresentationController?.prefersGrabberVisible = true
        frontController.present(nav, animated: true)
    }

    func revealImport(_ page: ChatController) {
        cancelOpening()
        skipRestoration()
        if let nav = page.navigationController, ownsInspector(nav) {
            nav.popToViewController(page, animated: false)
        } else if let side = sideChat?.navigationController, presentedViewController === side {
            closeInspector { self.revealImport(page) }
            return
        } else if let nav = page.navigationController, openChats.contains(page) {
            nav.popToViewController(page, animated: false)
            revealChat()
        } else {
            showChat(page, linked: false)
        }
        page.composer.focus()
    }
}

final class SharedItemsController: SettingsList {
    nonisolated static var available: Bool {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "T3ShareGroup") as? String else { return false }
        return group.hasPrefix("group.")
    }

    // Persist the receipt with the draft before reclaiming the extension's copy.
    // An interrupted cleanup must never offer the same text for import again.
    private static var importing = Set<UUID>()
    private static let receiptsKey = "sharedItems.imported"
    private static var receipts: [String] {
        get { UserDefaults.standard.stringArray(forKey: receiptsKey) ?? [] }
        set { UserDefaults.standard.set(newValue, forKey: receiptsKey) }
    }

    static func pending(in directory: URL? = nil) async throws -> [UUID] {
        let consumed = Set(receipts)
        let ids = try await Task.detached {
            let inbox = try SharedInbox(directory: directory)
            let ids = try inbox.ids()
            for id in ids where consumed.contains(id.uuidString) { try? inbox.remove(id) }
            return ids
        }.value
        let present = Set(ids.map(\.uuidString))
        if !consumed.isEmpty { receipts.removeAll { consumed.contains($0) && !present.contains($0) } }
        return ids.filter { !receipts.contains($0.uuidString) }
    }

    private weak var workspace: WorkspaceController?
    private var machines: [SavedEnvironment] = []
    private var ids: [UUID] = []
    private var requested: UUID?
    private var selected: UUID?
    private var previewText = ""
    private var thumbnails: [URL: UIImage] = [:]
    private var displayedProjects: [Project] = []
    private struct Destination: Equatable {
        let page: ChatController
        let draftID: String
        let title: String
        let project: String
    }
    private var displayedChats: [Destination] = []
    var onCountChange: ((Int) -> Void)?
    private var entry: SharedInbox.Entry?
    private var excluded = Set<URL>()
    private var loading: Task<Void, Never>?
    private var busy = false

    init(workspace: WorkspaceController?, start: UUID?) {
        self.workspace = workspace
        requested = start
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { loading?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Shared items")
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.reload() }, for: .valueChanged)
        reload()
    }

    func reload(start: UUID? = nil) {
        guard isViewLoaded, !busy else { return }
        loading?.cancel()
        requested = start ?? requested
        let preferred = requested ?? selected
        loading = Task { [weak self] in
            do {
                let ids = try await Self.pending()
                let machines = try await EnvironmentAuth.shared.saved()
                let id = preferred.flatMap { ids.contains($0) ? $0 : nil } ?? ids.first
                let (value, images) = await Task.detached {
                    let value = id.flatMap { try? SharedInbox().entry($0) }
                    var images: [URL: CGImage] = [:]
                    for file in (value?.files ?? []).prefix(8) {
                        images[file.url] = SharedInbox.thumbnail(file.url, pixels: 132)
                    }
                    return (value, images)
                }.value
                try Task.checkCancellation()
                guard let self else { return }
                self.ids = ids
                onCountChange?(ids.count)
                self.machines = machines
                if selected != id { excluded = [] }
                requested = nil
                selected = id
                entry = value
                thumbnails = images.mapValues { UIImage(cgImage: $0) }
                previewText = String((value?.text ?? "").prefix(240))
                if let id { workspace?.seenShares.insert(id) }
                refreshControl?.endRefreshing()
                render()
            } catch {
                guard !Task.isCancelled else { return }
                self?.refreshControl?.endRefreshing()
                self?.failure(error.localizedDescription)
            }
        }
    }

    private func render() {
        var buttons: [UIBarButtonItem] = []
        if let selected, let index = ids.firstIndex(of: selected) {
            buttons.append(UIBarButtonItem(systemItem: .trash, primaryAction: UIAction { [weak self] _ in
                self?.discard(selected)
            }))
            if ids.count > 1 {
                let choices = ids.enumerated().map { offset, id in
                    UIAction(title: String(localized: "\(offset + 1) of \(ids.count)"), state: offset == index ? .on : .off) { [weak self] _ in
                        self?.reload(start: id)
                    }
                }
                buttons.append(UIBarButtonItem(title: String(localized: "\(index + 1) of \(ids.count)"), menu: UIMenu(children: choices)))
            }
        }
        navigationItem.rightBarButtonItems = buttons
        workspaceChanged(force: true)
    }

    func workspaceChanged(force: Bool = false) {
        guard !busy, isViewLoaded else { return }
        let open = [workspace?.chat, workspace?.sideChat].compactMap { $0 }.filter { $0.canCompose && $0.thread?.archivedAt == nil }
        let chats = open.map { Destination(page: $0, draftID: $0.draftID, title: $0.thread?.title ?? $0.project.title, project: $0.project.title) }
        let projects = Array((workspace?.projects ?? []).lazy.filter { $0.raw["archivedAt"] == .null }.prefix(5))
        guard force || displayedProjects != projects || displayedChats != chats else { return }
        displayedProjects = projects
        displayedChats = chats
        guard let entry else {
            let message = selected == nil ? String(localized: "Share text, links or files to T3 Native from another app.")
                : String(localized: "This shared item could not be read.")
            sections = [Section(nil, [Row(message)])]
            return
        }
        var preview: [Row] = []
        if previewText != entry.text {
            preview.append(Row(previewText + "…", accessory: .disclosure) { [weak self] in
                let page = UIViewController()
                page.title = self?.title
                let text = UITextView()
                text.isEditable = false
                text.font = .preferredFont(forTextStyle: .body)
                text.adjustsFontForContentSizeCategory = true
                text.textContainerInset = UIEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
                text.text = entry.text
                page.view = text
                self?.navigationController?.pushViewController(page, animated: true)
            })
        } else if !previewText.isEmpty { preview.append(Row(previewText)) }
        for file in entry.files {
            let bytes = ByteCountFormatter.string(fromByteCount: Int64(file.sizeBytes), countStyle: .file)
            var row = Row(file.name, detail: bytes, symbol: "doc", accessory: workspace == nil ? .none : .toggle(!excluded.contains(file.url), { [weak self] include in
                if include { self?.excluded.remove(file.url) } else { self?.excluded.insert(file.url) }
                self?.workspaceChanged(force: true)
            }))
            row.thumbnail = thumbnails[file.url]
            preview.append(row)
        }
        guard let workspace else {
            sections = [Section(nil, preview, footer: String(localized: "Connect to a machine to add this to a draft."))]
            return
        }
        var result = [Section(nil, preview, footer: String(localized: "Review the draft before sending."))]
        if !workspace.canWrite {
            result.append(Section(nil, [Row(String(localized: "This connection is read-only."))]))
        } else if !entry.text.isEmpty || entry.files.contains(where: { !excluded.contains($0.url) }) {
            let rows = chats.map { chat in
                Row(chat.title, detail: chat.page.thread == nil ? String(localized: "New thread") : chat.project,
                    symbol: "bubble.left", color: .systemBlue) { [weak self] in
                    self?.add { workspace in
                        guard chat.page.draftID == chat.draftID, workspace.chat === chat.page || workspace.sideChat === chat.page else {
                            throw WorkspaceError.unavailable
                        }
                        return chat.page
                    }
                }
            }
            if !rows.isEmpty { result.append(Section(String(localized: "Add to draft"), rows)) }
            var newRows = projects.map(projectRow)
            newRows.append(Row(String(localized: "Choose a project or thread"), symbol: "magnifyingglass", accessory: .disclosure) { [weak self] in
                self?.chooseDestination()
            })
            result.append(Section(String(localized: "New draft on \(workspace.environment.name)"), newRows))
        }
        let others = machines.filter { $0.id != workspace.environment.id }.map { machine in
            Row(String(localized: "Switch to \(machine.name)"), detail: machine.address, symbol: "arrow.left.arrow.right") { [weak self, weak workspace] in
                self?.dismiss(animated: true) { [weak workspace] in workspace?.onSwitch?(machine, .sharedItem(entry.id)) }
            }
        }
        if !others.isEmpty { result.append(Section(nil, others)) }
        sections = result
    }

    private func projectRow(_ project: Project) -> Row {
        Row(project.title, detail: project.workspaceRoot, symbol: "folder", color: .systemBlue) { [weak self] in
            self?.addToProject(project.id)
        }
    }

    private func addToProject(_ id: String) {
        add { workspace in
            guard let current = workspace.project(id), current.raw["archivedAt"] == .null else { throw WorkspaceError.unavailable }
            return workspace.openChats.first { $0.threadID == nil && $0.newDraftKey == nil && $0.project.id == id }
                ?? ChatController(workspace: workspace, project: current, thread: nil)
        }
    }

    private func chooseDestination() {
        guard let workspace, let selected else { return }
        let ready = workspace.sidebar.hasTagSettings || workspace.sidebar.tagSettingsUnavailable
        var shell = workspace.snapshot
        if !ready { shell.threads = [] }
        let picker = CommandPalette(data: ready && workspace.connected ? workspace.data : nil, shell: shell,
                                    current: nil, actions: [], machines: [], tags: workspace.sidebar.tagVisibility,
                                    choosingDraft: true) { [weak self] target in
            guard let self, self.selected == selected else { return }
            switch target {
            case .project(let id): addToProject(id)
            case .thread(let id): addToThread(id, share: selected)
            case .message(let thread, _): addToThread(thread.id, share: selected)
            case .machine, .action: break
            }
        }
        present(UINavigationController(rootViewController: picker), animated: true)
    }

    private func addToThread(_ id: String, share: UUID) {
        guard let workspace else { return }
        performAction { [weak self] in
            let thread: ThreadSummary
            if let local = workspace.snapshot.threads.first(where: { $0.id == id }) { thread = local }
            else { thread = try await workspace.data.lookupThread(id) }
            guard let self, selected == share else { return }
            add { workspace in
                let current = workspace.snapshot.threads.first { $0.id == id } ?? thread
                guard current.archivedAt == nil, !current.isProviderAgent,
                      !workspace.sidebar.visibleThreads([current]).isEmpty,
                      let project = workspace.project(current.projectId) else { throw WorkspaceError.unavailable }
                return workspace.openChats.first { $0.threadID == id }
                    ?? ChatController(workspace: workspace, project: project, thread: current)
            }
        }
    }

    private func discard(_ id: UUID) {
        let alert = UIAlertController(title: String(localized: "Delete shared item?"), message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Delete"), style: .destructive) { [weak self] _ in
            self?.performAction { [weak self] in
                try await Task.detached { try SharedInbox().remove(id) }.value
                self?.reload()
            }
        })
        present(alert, animated: true)
    }

    private func add(to destination: @escaping (WorkspaceController) throws -> ChatController) {
        guard let workspace, let entry, !busy else { return }
        busy = true
        loading?.cancel()
        refreshControl?.endRefreshing()
        let files = entry.files.filter { !excluded.contains($0.url) }
        let nav = navigationController
        nav?.isModalInPresentation = true
        nav?.view.isUserInteractionEnabled = false
        let spinner = UIActivityIndicatorView(style: .large)
        spinner.center = nav.map { CGPoint(x: $0.view.bounds.midX, y: $0.view.bounds.midY) } ?? view.center
        spinner.autoresizingMask = [.flexibleLeftMargin, .flexibleRightMargin, .flexibleTopMargin, .flexibleBottomMargin]
        spinner.startAnimating()
        nav?.view.addSubview(spinner)
        Task {
            defer {
                busy = false
                spinner.removeFromSuperview()
                nav?.view.isUserInteractionEnabled = true
                nav?.isModalInPresentation = false
            }
            do {
                let page = try await Self.importEntry(entry, files: files) {
                    guard workspace.viewIfLoaded?.window != nil || workspace.presentedViewController != nil,
                          self.viewIfLoaded?.window != nil || nav?.viewIfLoaded?.window != nil else { throw WorkspaceError.unavailable }
                    return try destination(workspace)
                }
                nav?.dismiss(animated: true) { workspace.revealImport(page) }
            } catch { nav?.frontController.reportFailure(error) }
        }
    }

    static func importEntry(_ entry: SharedInbox.Entry, files: [SharedInbox.File], directory: URL? = nil,
                            destination: () throws -> ChatController) async throws -> ChatController {
        guard !receipts.contains(entry.id.uuidString), importing.insert(entry.id).inserted else { throw WorkspaceError.unavailable }
        defer { importing.remove(entry.id) }
        let copies = try await Task.detached {
            let stored = try SharedInbox(directory: directory).entry(entry.id)
            let included = Set(files.map(\.url))
            let selected = stored.files.filter { included.contains($0.url) }
            guard stored.text == entry.text, selected.count == files.count else { throw WorkspaceError.unavailable }
            guard !stored.text.isEmpty || !selected.isEmpty else { throw SharedInbox.Problem.empty }
            var copies: [ComposerAttachment] = []
            do {
                for file in selected { copies.append(try ComposerAttachment.copy(from: file.url, name: file.name)) }
                return copies
            } catch {
                copies.forEach { $0.remove() }
                throw error
            }
        }.value
        do {
            try Task.checkCancellation()
            let page = try destination()
            guard page.canCompose, page.thread?.archivedAt == nil else { throw WorkspaceError.readOnly }
            page.loadViewIfNeeded()
            try page.composer.importShared(entry.text, files: copies, maxFileBytes: page.workspace?.catalog?.maxFileUploadBytes)
            receipts.append(entry.id.uuidString)
            do {
                try await Task.detached { try SharedInbox(directory: directory).remove(entry.id) }.value
                receipts.removeAll { $0 == entry.id.uuidString }
            } catch {
                // The draft is saved. Retry cleanup the next time the inbox opens.
            }
            return page
        } catch {
            copies.forEach { $0.remove() }
            throw error
        }
    }
}
