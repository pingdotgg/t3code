import UIKit

private final class ThreadTableView: ReadingTableView {
    override func didLayoutRows() {
        guard let list = delegate as? ThreadListViewController else { return }
        // The hidden sidebar changes width before it leaves the window.
        if let workspace = list.splitViewController as? WorkspaceController, !workspace.isCollapsed,
           workspace.hasInspector, workspace.displayMode == .secondaryOnly { return }
        guard list.canAnchorRows, !hasUncommittedUpdates else {
            anchor = nil
            return
        }
        keepReadingPosition { $0 is SidebarCell }
    }

    // With immediate highlights, a drag on a row's button must still scroll.
    override func touchesShouldCancel(in view: UIView) -> Bool {
        view is UIButton || super.touchesShouldCancel(in: view)
    }
}

class ThreadListViewController: UITableViewController {
    private(set) var searchOnAppear = false
    private(set) lazy var searchButton: UIBarButtonItem = {
        let button = UIBarButtonItem(systemItem: .search, primaryAction: UIAction { [weak self] _ in self?.focusSearch() })
        button.accessibilityLabel = String(localized: "Search threads")
        button.accessibilityIdentifier = "sidebar.focusSearch"
        button.isHidden = true
        return button
    }()
    private var returnInset: CGFloat = 0
    private var preview: Task<Void, Never>?
    private var highlightingRow = false
    private var swipingRow = false
    var deferredRefresh = false
    // A drag, search or new selection also cancels the old row's anchor.
    var pendingReveal: RecentChatID? {
        didSet {
            revealedSelection = nil
            beforeDisconnect = nil
        }
    }
    private(set) var revealedSelection: RecentChatID?
    private(set) var selecting = false
    private var selectionCount: Int?
    private lazy var selectionButton = UIBarButtonItem(menu: UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] complete in
            complete(self?.selectionActions() ?? [])
        }
    ]))
    private lazy var clearSelectionButton = UIBarButtonItem(title: String(localized: "Deselect all"), primaryAction: UIAction { [weak self] _ in
        self?.clearSelection()
        self?.updateSelectionButtons()
    })
    private(set) lazy var selectionItems: [UIBarButtonItem] = [
        UIBarButtonItem(title: String(localized: "Select all"), primaryAction: UIAction { [weak self] _ in self?.selectAllThreads() }),
        .flexibleSpace(), clearSelectionButton
    ]

    struct DeliveryNotice: Equatable {
        let machineID: String
        let commandID: String
        let message: String
        let detail: String
    }

    private var shownNotice: DeliveryNotice?
    private(set) var deliveryItems: [UIBarButtonItem]?

    // Use the same slot as Undo. Inserting a row above the viewport hides the result.
    func setDeliveryNotice(_ notice: DeliveryNotice?, dismiss: @escaping (DeliveryNotice) -> Void) -> Bool {
        guard notice != shownNotice else { return false }
        shownNotice = notice
        guard let notice else { deliveryItems = nil; return true }
        var config = UIButton.Configuration.plain()
        config.attributedTitle = AttributedString(notice.message, attributes: AttributeContainer()
            .font(UIFont.preferredFont(forTextStyle: .footnote)).foregroundColor(UIColor.warningInk))
        config.attributedSubtitle = AttributedString(notice.detail, attributes: AttributeContainer()
            .font(UIFont.preferredFont(forTextStyle: .caption1)).foregroundColor(UIColor.label))
        config.titleAlignment = .leading
        config.titleLineBreakMode = .byTruncatingTail
        config.subtitleLineBreakMode = .byTruncatingTail
        config.image = UIImage(systemName: "xmark.circle")
        config.imagePlacement = .trailing
        config.imagePadding = 8
        config.contentInsets = .init(top: 0, leading: 6, bottom: 0, trailing: 6)
        config.baseForegroundColor = .secondaryLabel
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in dismiss(notice) })
        button.accessibilityIdentifier = "sidebar.delivery"
        button.accessibilityLabel = notice.message + " " + notice.detail
        button.accessibilityHint = String(localized: "Dismiss")
        button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        deliveryItems = [.flexibleSpace(), UIBarButtonItem(customView: button), .flexibleSpace()]
        return true
    }

    override func loadView() {
        let list = ThreadTableView(frame: .zero, style: .plain)
        list.delaysContentTouches = false
        list.allowsMultipleSelectionDuringEditing = true
        list.delegate = self
        tableView = list
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(self, selector: #selector(rowLayoutChanged),
                                               name: ThreadRowLayout.didChange, object: nil)
    }

    @objc func rowLayoutChanged() { refresh() }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(title: String(localized: "Search threads"), action: #selector(focusSearch),
                      input: "f", modifierFlags: .command)]
    }

    @objc func focusSearch() {
        pendingReveal = nil
        guard viewIfLoaded?.window != nil, let header = tableView.tableHeaderView as? ThreadSearchHeader,
              header.canFocus() else { searchOnAppear = true; return }
        endSelection()
        resetLayoutAnchor()
        tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        // Measuring the newly visible rows can shift the table by the change in estimated height.
        tableView.layoutIfNeeded()
        tableView.contentOffset.y = -tableView.adjustedContentInset.top
        searchOnAppear = !header.field.becomeFirstResponder()
    }

    override func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard let header = (scrollView as? UITableView)?.tableHeaderView else { return }
        let visible = scrollView.contentOffset.y + scrollView.adjustedContentInset.top < header.frame.maxY
        if searchButton.isHidden != visible { searchButton.isHidden = visible }
    }

    func threadRowsAction(filter: SidebarFilter = .init()) -> UIAction {
        UIAction(title: String(localized: "Thread rows"), image: UIImage(systemName: "list.bullet.rectangle")) { [weak self] _ in
            guard let self else { return }
            let page = ThreadRowsViewController(filter: filter)
            page.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak page] _ in
                page?.dismiss(animated: true)
            })
            let navigation = UINavigationController(rootViewController: page)
            (splitViewController as? WorkspaceController)?.placeSheet(navigation)
            present(navigation, animated: true)
        }
    }

    // Prepare only local text during the tap. The live row must match the Markdown
    // cache key exactly. Opening a connection or marking the thread read waits for selection.
    func preparePreview(_ id: String, on workspace: WorkspaceController?) {
        guard !selecting, let workspace else { return }
        preview?.cancel()
        let width = splitViewController.flatMap {
            $0.isCollapsed ? nil : $0.viewController(for: .secondary)?.viewIfLoaded?.bounds.width
        } ?? tableView.bounds.width
        let category = traitCollection.preferredContentSizeCategory
        let previews = workspace.environment.permissions.contains("filesystem:read")
        preview = Task.detached(priority: .userInitiated) { [data = workspace.data] in
            // Give the pan recognizer time to cancel a brief highlight during a flick.
            do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
            guard let saved = await data.savedPreview(id), !Task.isCancelled,
                  let reply = saved.items.suffix(4).last(where: { $0.kind == .assistant && $0.text.utf8.count > 4096 }),
                  !reply.text.hasSuffix("…") else { return }
            let sizes = await ReadingSizes.forTimeline
            let metrics = TimelineMetrics(width: width, category: category, previews: true, workspacePreviews: previews, sizes: sizes)
            _ = ChatMarkdown.render(reply.text, category: metrics.category, width: metrics.width,
                                    interactive: true, previews: metrics.workspacePreviews, sizes: metrics.sizes)
        }
    }

    // A swipe resolves its actions by index path after the initial press.
    // Keep that row in place until UIKit dismisses its actions.
    var interactingWithRows: Bool {
        highlightingRow || swipingRow || tableView.isDragging || tableView.isDecelerating
    }

    func refresh() {}

    // Keep rows still under the finger. A chat opened straight from Recents
    // can be the first visit to this machine, with no list behind it yet.
    var keepRowsDuringBack: Bool {
        guard transitionCoordinator?.isInteractive == true else { return false }
        return (0..<tableView.numberOfSections).contains { tableView.numberOfRows(inSection: $0) > 0 }
    }

    override func tableView(_ tableView: UITableView, didHighlightRowAt indexPath: IndexPath) {
        pendingReveal = nil
        highlightingRow = true
    }

    override func tableView(_ tableView: UITableView, didUnhighlightRowAt indexPath: IndexPath) {
        highlightingRow = false
        preview?.cancel()
        preview = nil
        if deferredRefresh { refresh() }
    }

    override func tableView(_ tableView: UITableView, willBeginEditingRowAt indexPath: IndexPath) {
        swipingRow = true
    }

    override func tableView(_ tableView: UITableView, didEndEditingRowAt indexPath: IndexPath?) {
        swipingRow = false
        if deferredRefresh { refresh() }
    }

    override func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        pendingReveal = nil
        resetLayoutAnchor()
    }

    override func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        pendingReveal = nil
        resetLayoutAnchor()
        return true
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate && deferredRefresh { refresh() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        if deferredRefresh { refresh() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        // Opening a tool hides the list without changing what the user was reading.
        pendingReveal = (splitViewController as? WorkspaceController)?.hasInspector == true ? revealedSelection : nil
        highlightingRow = false
        swipingRow = false
        preview?.cancel()
        preview = nil
    }

    func canSelectThread(at path: IndexPath) -> Bool { false }
    func selectionActions() -> [UIMenuElement] { [] }
    func selectionModeChanged() {}
    func selectCurrent() {}
    var allowsSelectionReveal: Bool { false }
    var loadingRows: Bool { false }

    fileprivate var canAnchorRows: Bool {
        guard !tableView.isTracking, !interactingWithRows, !selecting, allowsSelectionReveal,
              let workspace = splitViewController as? WorkspaceController else { return false }
        if workspace.isCollapsed { return navigationController?.topViewController === self && transitionCoordinator == nil }
        return workspace.displayMode == .oneBesideSecondary || workspace.displayMode == .oneOverSecondary
    }

    // A snapshot owns its own position restoration. Its rows can reuse old index paths.
    func resetLayoutAnchor() {
        (tableView as? ThreadTableView)?.anchor = nil
    }

    enum ThreadPlacement { case unchanged, moved, removed }
    typealias ReadingPosition = (id: MachineInbox.ID, updated: Date?, delta: CGFloat)
    private var beforeDisconnect: ReadingPosition?

    // A short outage can hide every visible thread. Keep one position until the
    // live list returns, unless the user has already moved on.
    func positionForUpdate(
        reset: Bool, selected: IndexPath? = nil, offline: (String) -> Bool,
        threadAt: (IndexPath) -> (MachineInbox.ID, Date?)?,
        placement: (ReadingPosition) -> ThreadPlacement
    ) -> ReadingPosition? {
        guard !reset else { beforeDisconnect = nil; return nil }
        if let saved = beforeDisconnect, !offline(saved.id.machine) {
            beforeDisconnect = nil
            if placement(saved) == .unchanged { return saved }
        }
        let offset = tableView.contentOffset.y
        // Following a selected row here would move Search under the navigation
        // bar when another machine inserts a Working section.
        guard offset > 1 - tableView.adjustedContentInset.top else { return nil }
        let viewport = tableView.bounds.inset(by: tableView.adjustedContentInset)
        var quiet, moved: ReadingPosition?
        for path in tableView.indexPathsForVisibleRows ?? [] {
            let frame = tableView.rectForRow(at: path)
            guard frame.minY >= viewport.minY, frame.minY < viewport.maxY,
                  let (id, updated) = threadAt(path) else { continue }
            let row: ReadingPosition = (id, updated, frame.minY - offset)
            if beforeDisconnect == nil, !selecting, pendingReveal == nil, offline(id.machine) {
                beforeDisconnect = row
            }
            switch placement(row) {
            case .unchanged:
                if path == selected, frame.maxY <= viewport.maxY { return row }
                if quiet == nil { quiet = row }
            case .moved:
                if moved == nil { moved = row }
            case .removed: break
            }
        }
        return quiet ?? moved
    }

    // Offline lists can contain only project headings and local drafts.
    func firstSurvivingRow<Section, Row>(
        in source: UITableViewDiffableDataSource<Section, Row>, next: NSDiffableDataSourceSnapshot<Section, Row>
    ) -> (row: Row, delta: CGFloat)? {
        let area = tableView.bounds.inset(by: tableView.adjustedContentInset)
        guard area.minY > 1 else { return nil }
        for path in tableView.indexPathsForVisibleRows ?? [] {
            let frame = tableView.rectForRow(at: path)
            guard frame.minY >= area.minY, frame.minY < area.maxY,
                  let row = source.itemIdentifier(for: path), next.indexOfItem(row) != nil else { continue }
            return (row, frame.minY - tableView.contentOffset.y)
        }
        return nil
    }

    func restorePosition(_ path: IndexPath, delta: CGFloat) {
        tableView.layoutIfNeeded()
        let bottom = tableView.contentSize.height + tableView.adjustedContentInset.bottom - tableView.bounds.height
        let y = tableView.rectForRow(at: path).minY
        let target = max(-tableView.adjustedContentInset.top, min(bottom, y - delta))
        if abs(target - tableView.contentOffset.y) > 0.5 {
            // layoutIfNeeded measured UIKit's provisional offset. Follow the
            // restored row if sizing the newly visible cells changes it again.
            resetLayoutAnchor()
            if canAnchorRows, let list = tableView as? ThreadTableView {
                let viewport = list.bounds.inset(by: list.adjustedContentInset)
                list.anchor = (path, y - target, list.contentSize.height, viewport.size, abs(target - bottom) < 0.5)
            }
            tableView.contentOffset.y = target
        }
    }

    var revealedRow: IndexPath? {
        guard let revealedSelection, canAnchorRows,
              (splitViewController as? WorkspaceController)?.recentChatID == revealedSelection else { return nil }
        return tableView.indexPathForSelectedRow
    }

    func revealSelection(_ target: RecentChatID) {
        pendingReveal = target
        revealSelectionIfReady()
    }

    // Several machines can insert projects above the selected row during startup.
    // Only a launch or an explicit jump through Recents can move the list.
    func revealSelectionIfReady() {
        guard let pendingReveal, viewIfLoaded?.window != nil,
              let workspace = splitViewController as? WorkspaceController,
              workspace.environment.id == pendingReveal.machine, workspace.displayMode != .automatic else { return }
        // A recent thread can restore its file first. Wait for the sidebar overlay.
        if !workspace.isCollapsed, workspace.displayMode == .secondaryOnly { return }
        guard !workspace.isCollapsed, allowsSelectionReveal,
              !selecting, !interactingWithRows else { self.pendingReveal = nil; return }
        guard let current = workspace.recentChatID else { return }
        guard current == pendingReveal else { self.pendingReveal = nil; return }
        selectCurrent()
        guard let path = tableView.indexPathForSelectedRow, tableView.bounds.height > 0 else { return }
        let frame = tableView.rectForRow(at: path)
        let viewport = tableView.bounds.inset(by: tableView.adjustedContentInset)
        if frame.minY < viewport.minY || frame.maxY > viewport.maxY {
            tableView.scrollToRow(at: path, at: .middle, animated: false)
        }
        // A cached project can be followed by a larger live snapshot.
        if !deferredRefresh, !loadingRows { self.pendingReveal = nil }
        revealedSelection = current
    }

    func selectThreadsAction<Section, Row>(in source: UITableViewDiffableDataSource<Section, Row>, startingAt row: Row? = nil) -> UIAction {
        UIAction(title: String(localized: "Select threads"), image: UIImage(systemName: "checkmark.circle")) { [weak self, weak source] _ in
            guard let row else { self?.beginSelection(); return }
            if let path = source?.indexPath(for: row) { self?.beginSelection(initial: path) }
        }
    }

    func selectedRows<Section, Row>(in source: UITableViewDiffableDataSource<Section, Row>) -> [Row] {
        (tableView.indexPathsForSelectedRows ?? []).compactMap { source.itemIdentifier(for: $0) }
    }

    // Follow the same threads through moves. A row at the old position can belong to another machine.
    func restoreSelection<Section, Row>(_ rows: [Row], in source: UITableViewDiffableDataSource<Section, Row>) {
        guard selecting else { selectCurrent(); return }
        let paths = Set(rows.compactMap { source.indexPath(for: $0) }.filter { canSelectThread(at: $0) })
        let current = Set(tableView.indexPathsForSelectedRows ?? [])
        for path in current.subtracting(paths) { tableView.deselectRow(at: path, animated: false) }
        for path in paths.subtracting(current) { tableView.selectRow(at: path, animated: false, scrollPosition: .none) }
        updateSelectionButtons()
    }

    override func tableView(_ tableView: UITableView, shouldBeginMultipleSelectionInteractionAt path: IndexPath) -> Bool {
        canSelectThread(at: path)
    }

    override func tableView(_ tableView: UITableView, didBeginMultipleSelectionInteractionAt path: IndexPath) {
        beginSelection(initial: path)
    }

    override func tableView(_ tableView: UITableView, willSelectRowAt path: IndexPath) -> IndexPath? {
        selecting && !canSelectThread(at: path) ? nil : path
    }

    override func tableView(_ tableView: UITableView, didDeselectRowAt path: IndexPath) {
        if selecting { updateSelectionButtons() }
    }

    private func clearSelection(except initial: IndexPath? = nil) {
        for path in tableView.indexPathsForSelectedRows ?? [] where path != initial {
            tableView.deselectRow(at: path, animated: false)
        }
    }

    func beginSelection(initial: IndexPath? = nil) {
        guard !selecting, initial.map({ canSelectThread(at: $0) }) != false else { return }
        pendingReveal = nil
        selecting = true
        tableView.tableHeaderView?.endEditing(true)
        tableView.tableHeaderView?.isUserInteractionEnabled = false
        clearSelection(except: initial)
        if !tableView.isEditing { tableView.setEditing(true, animated: true) }
        if let initial { tableView.selectRow(at: initial, animated: false, scrollPosition: .none) }
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.endSelection()
        })
        navigationItem.rightBarButtonItems = [selectionButton]
        updateSelectionButtons()
        selectionModeChanged()
    }

    private func selectAllThreads() {
        guard selecting else { return }
        for section in 0..<tableView.numberOfSections {
            for row in 0..<tableView.numberOfRows(inSection: section) {
                let path = IndexPath(row: row, section: section)
                if canSelectThread(at: path) { tableView.selectRow(at: path, animated: false, scrollPosition: .none) }
            }
        }
        updateSelectionButtons()
    }

    func updateSelectionButtons() {
        let count = tableView.indexPathsForSelectedRows?.count ?? 0
        guard selectionCount != count else { return }
        selectionCount = count
        selectionButton.title = String(localized: "Actions (\(count))")
        selectionButton.isEnabled = count > 0
        clearSelectionButton.isEnabled = count > 0
    }

    func endSelection() {
        guard selecting else { return }
        selecting = false
        tableView.tableHeaderView?.isUserInteractionEnabled = true
        clearSelection()
        tableView.setEditing(false, animated: true)
        selectionModeChanged()
        selectCurrent()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // Interactive Back removes the toolbar's safe area until the gesture
        // finishes. Keep enough room for the last row, even across a cancelled pop.
        guard splitViewController?.isCollapsed == true else { return }
        let required = tableView.contentOffset.y + tableView.bounds.height - tableView.contentSize.height
        let extra = min(required, tableView.adjustedContentInset.bottom) - tableView.contentInset.bottom
        guard tableView.contentSize.height > 0, extra > 0 else { return }
        returnInset += extra
        tableView.contentInset.bottom += extra
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if returnInset > 0 {
            tableView.contentInset.bottom -= returnInset
            returnInset = 0
        }
        revealSelectionIfReady()
        // Do this after the first inbox layout and outside gesture tracking.
        RunLoop.main.perform(inModes: [.default]) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.viewIfLoaded?.window != nil, !self.tableView.isTracking,
                      !self.tableView.isDecelerating, self.navigationController?.topViewController === self,
                      let workspace = self.splitViewController as? WorkspaceController else { return }
                guard let composer = workspace.sessions?.firstComposer else { return }
                composer.loadViewIfNeeded()
                // UIKit sets up keyboard tracking on the window's first attached guide.
                _ = workspace.view.keyboardLayoutGuide
            }
        }
    }
}
