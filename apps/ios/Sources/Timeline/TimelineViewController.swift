import UIKit

extension UIAction.Identifier {
    static let restoreDraft = Self("thread.restoreDraft")
    static let stopTurn = Self("thread.stop")
    static let pauseFollow = Self("thread.pauseFollow")
}

// A link can move before the finger lands. Hold the reply at touch-down
// and leave activation, selection and scrolling to UIKit.
private final class ReplyContact: UIGestureRecognizer {
    weak var timeline: TimelineViewController?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        state = .failed
        if let touch = touches.first { timeline?.holdReply(at: touch.location(in: view)) }
    }
}

final class TimelineViewController: UIViewController, UICollectionViewDataSource, UICollectionViewDelegate {
    var onReadingStopped: (() -> Void)?
    var onReaderVisibility: ((Bool) -> Void)?
    var onLoadEarlier: ((TimelineRequest) -> Void)?
    var forkAction: ((TimelineItem, Int) -> UIAction?)?
    var showReadAloudBar: ((ReadAloudBar) -> Void)?
    private var canReadAloud = false
    private var speech: (item: TimelineItem, player: ReadAloud, bar: ReadAloudBar)?
    private var followsSpeech = false
    private var scrolledDuringSpeech: CFTimeInterval?
    private var pendingSpeechJump = false
    var senderTitle: ((AgentThread) -> String?)?
    var cwd: String? {
        didSet { if oldValue != cwd, isViewLoaded { configureVisibleCells() } }
    }
    var onOpenSender: ((AgentThread) -> Void)?
    var onOpenReference: ((SentReference) -> Void)?
    var onOpenURL: ((URL) -> Void)?
    var fileMenu: ((URL) -> UIMenu?)?
    var onSelectItem: ((TimelineItem) -> Void)?
    var signInHeader: ((MCPSignInNotice) -> TimelineRow.Header?)?
    var retryAction: ((TimelineItem) -> UIAction?)?
    var canRewind: ((TimelineItem) -> Bool)?
    var onRewind: ((TimelineItem) -> Void)?
    var onOpenAttachment: ((JSON, [JSON]) -> Void)?
    var makeOutput: ((TimelineItem) -> InlineOutput?)?
    private var output: InlineOutput?
    private var preparingOutput: OutputPage.Preparation?
    var loadItem: ((String) async throws -> JSON)?
    var onOpenDetails: ((TimelineItem) -> Void)?
    var thumbnail: ((JSON) async -> UIImage?)? {
        didSet { viewIfLoaded?.setNeedsLayout() }
    }
    var workspaceThumbnail: ((URL) async -> UIImage?)? {
        didSet { viewIfLoaded?.setNeedsLayout() }
    }
    var onQuote: ((String) -> Void)?
    var onCite: ((TimelineItem, String, NSRange) -> Void)?
    var onFindVisibility: ((Bool) -> Void)?
    var findEntry: ((String) async throws -> String?)?
    var scrollView: UIScrollView { list }

    private let layout = TimelineLayout()
    private lazy var list = UICollectionView(frame: .zero, collectionViewLayout: layout)
    private lazy var listTop = list.topAnchor.constraint(equalTo: view.topAnchor)
    private lazy var listBottom = list.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor)
    private weak var messageIndex: MessageIndexController?
    private var findSession: TimelineFindSession?
    private var lastQuery: String?
    private var moreResults: UIButton?
    private var latest: UIButton?
    private var match: TimelineMatch?
    private var pendingMatch = false
    private var items: [TimelineItem] = []
    private var filter = TimelineFilter()
    private var visibilityRevision = TimelineVisibilityRevision()
    private var order: UUID?
    private var snapshot: UUID?
    private var rows: [TimelineRow] = []
    private var indices: [TimelineRow.ID: Int] = [:]
    private var open: Set<TimelineRow.ID> = []
    private var pages = TimelinePages()
    private var loading: TimelineRequest?
    private var openingSteps: (id: String, cursor: String)?
    private var isCached = false
    private var requestedEarlier = false
    private var sizes = ReadingSizes()
    private var metrics = TimelineMetrics(width: 0, category: .large)
    private var viewport = CGSize.zero
    private var texts: [String: TimelineText] = [:]
    private var resumeText: [String: TimelineText] = [:]

    // Rebuild long messages' glyphs while UIKit sets up the destination. Only
    // the matching revision and viewport can claim a prepared layout.
    func prepareReturn(_ saved: [String: TimelineText]) {
        resumeText = saved
        let replies = saved.filter { $0.value.isLongReply }
        guard !replies.isEmpty else { return }
        let work = Task.detached(priority: .userInitiated) {
            replies.mapValues { text in
                autoreleasepool { TimelineText(snapshot: text, prepareLayout: true) }
            }
        }
        installWhenReady(work)
    }

    // Start with the saved reading position or the last reply, before the
    // split view finishes its first layout. A changed width invalidates it.
    func opening(at bookmark: Bookmark?, metrics: TimelineMetrics) -> Opening? {
        guard items.isEmpty, resumeText.isEmpty, rendering == nil else { return nil }
        if let anchor = bookmark?.anchor {
            guard case .item(let id) = anchor.id else { return nil }
            return Opening(target: self, entry: id, metrics: metrics)
        }
        return Opening(target: self, entry: nil, metrics: metrics)
    }

    struct Opening: Sendable {
        fileprivate weak var target: TimelineViewController?
        fileprivate let entry: String?
        fileprivate let metrics: TimelineMetrics

        func prepare(_ items: [TimelineItem]) {
            let reply = if let entry { items.first { $0.id == entry } }
                else { items.suffix(4).last { $0.kind == .assistant || $0.kind == .user } }
            guard let reply, reply.kind == .assistant, reply.text.utf8.count > 4096 else { return }
            let work = Task.detached(priority: .userInitiated) {
                [reply.id: autoreleasepool { TimelineText(item: reply, metrics: metrics) }]
            }
            Task { @MainActor in
                guard let target, target.items.isEmpty, target.rendering == nil else { return }
                target.installWhenReady(work)
            }
        }
    }

    private func installWhenReady(_ work: Task<[String: TimelineText], Never>) {
        rendering = Task { [weak self] in
            let ready = await work.value
            guard let self, !Task.isCancelled else { return }
            rendering = nil
            for (id, text) in ready { resumeText[id] = text }
            guard !rows.isEmpty else { return }
            restoreVisibleText()
            refresh(measured: ready.keys.compactMap { self.indices[.item($0)] })
            for text in ready.values { _ = text.takeLayout() }
        }
    }

    private func restoreVisibleText() {
        guard !resumeText.isEmpty, !rows.isEmpty else { return }
        for (id, text) in resumeText {
            guard text.metrics == metrics, let index = indices[.item(id)], let item = rows[index].body(in: items),
                  item.revision == text.revision else { resumeText[id] = nil; continue }
            if text.isLongReply && rendering != nil { continue }
            texts[id] = text
            resumeText[id] = nil
        }
    }

    func visibleText() -> [String: TimelineText] {
        var remaining = 65_536
        var saved: [String: TimelineText] = [:]
        for index in layout.frames.rows(in: list.bounds) {
            guard let item = rows[index].body(in: items), let text = texts[item.id],
                  text.revision == item.revision, text.string.length <= remaining else { continue }
            remaining -= text.string.length
            saved[item.id] = TimelineText(snapshot: text)
        }
        return saved
    }

    private var previousWidths: [String: TimelineText] = [:]
    private var evictedHeights: [String: CGFloat] = [:]
    private var tracksRowViewport = false
    private var readyWindow: Range<Int>?
    private(set) var rendering: Task<Void, Never>?
    private var followsEnd = true
    private var question: TimelineRow.ID?
    var followsLatest: Bool { followsEnd && restoring == nil && findSession == nil }
    var followingLivePage: Bool { followsLatest && !isCached && !rows.isEmpty }
    private var jumping = false
    private var updating = false

    fileprivate struct Anchor: Codable, Equatable {
        let id: TimelineRow.ID
        let offset: CGFloat
        let fraction: CGFloat
        var line: TimelineCell.ReadingLine?
    }
    private var anchor: Anchor?
    private var recordedOffset: CGFloat?
    private var reflow: Anchor?
    private var restoring: Bookmark?
    private var requestedPages: TimelinePages?

    struct Bookmark: Codable, Equatable {
        fileprivate let anchor: Anchor?
        fileprivate let entryID: String?
        fileprivate var ordinal: Int?
        fileprivate var run: String?
        fileprivate let width: CGFloat
        fileprivate var open: Set<TimelineRow.ID>
    }

    var historyTarget: String? { findSession?.historyTarget ?? restoring?.entryID }

    private func visibleCell(for id: TimelineRow.ID) -> TimelineCell? {
        guard let index = indices[id] else { return nil }
        return list.cellForItem(at: IndexPath(item: index, section: 0)) as? TimelineCell
    }

    private var readingAnchor: Anchor? {
        if let reflow { return reflow }
        guard var position = anchor else { return nil }
        if let cell = visibleCell(for: position.id) {
            position.line = cell.readingLine(at: position.offset, keeping: position.line?.character)
        }
        return position
    }

    var bookmark: Bookmark? {
        if let restoring { return restoring }
        let position = followsEnd ? nil : readingAnchor
        guard position != nil || !open.isEmpty else { return nil }
        let row = position.flatMap { index(for: $0.id) }.map { rows[$0] }
        let item = row.map { items[$0.range.lowerBound] }
        var expanded = open
        if let row, case .item = row.id, let item, item.isStep {
            // The first page after reopening may omit the group's original first step.
            if let group = open.first(where: { id in
                guard case .group = id, let index = indices[id] else { return false }
                return rows[index].range.contains(row.range.lowerBound)
            }) { expanded.remove(group) }
            expanded.insert(.group(item.id))
        }
        return Bookmark(anchor: position, entryID: item?.raw["messageId"].string ?? item?.id,
                        ordinal: item?.raw["ordinal"].int, run: item?.runId, width: metrics.width, open: expanded)
    }

    var findState: TimelineFindSession.State? {
        guard let session = findSession else { return nil }
        var target = session.pendingTarget
        if target == nil, let match {
            let item = indices[.item(match.id)].map { items[rows[$0].range.lowerBound] }
            target = .init(entryID: match.id, range: match.range, ordinal: item?.raw["ordinal"].int, run: item?.runId)
        }
        return .init(input: session.input, target: target, followsMatch: session.followsMatch && target != nil)
    }

    func restore(_ bookmark: Bookmark?, find: TimelineFindSession.State? = nil) {
        reflow = nil
        restoring = bookmark?.anchor == nil || find?.followsMatch == true ? nil : bookmark
        requestedPages = nil
        open = bookmark?.open ?? []
        followsEnd = true
        jumping = false
        if let find, findSession == nil {
            loadViewIfNeeded()
            if filter.mode != .showAll { filter.revealed = find.target?.entryID }
            startFind().restore(find)
        }
        guard viewport != .zero else { return }
        rebuild()
        applyPosition()
    }

    @objc private func updateReadingSizes() {
        sizes = .forTimeline
        view.setNeedsLayout()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        sizes = .forTimeline
        filter.mode = .current
        canReadAloud = ReadAloudPreferences.enabled
        NotificationCenter.default.addObserver(self, selector: #selector(updateReadAloud), name: ReadAloudPreferences.changed, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(updateVisibility), name: ToolVisibility.didChange, object: nil)
        for name in [ReadingSizes.didChange, UIAccessibility.voiceOverStatusDidChangeNotification,
                     UIAccessibility.switchControlStatusDidChangeNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(updateReadingSizes), name: name, object: nil)
        }
        view.backgroundColor = .appBackground
        list.backgroundColor = .clear
        list.accessibilityIdentifier = "thread.timeline"
        let contact = ReplyContact()
        contact.timeline = self
        list.addGestureRecognizer(contact)
        list.alwaysBounceVertical = true
        list.keyboardDismissMode = .interactive
        list.contentInsetAdjustmentBehavior = .never
        list.automaticallyAdjustsScrollIndicatorInsets = false
        list.register(TimelineCell.self, forCellWithReuseIdentifier: "message")
        list.register(TimelineCell.self, forCellWithReuseIdentifier: "tool")
        list.register(TimelineCell.self, forCellWithReuseIdentifier: "stream")
        list.dataSource = self
        list.delegate = self
        list.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(list)

        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            list.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            list.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            listTop, listBottom
        ])
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.view.setNeedsLayout()
        }
    }

    private var liveReply: Bool {
        // A touch can precede the first line that makes the reply scroll.
        !isCached && !rows.isEmpty && (filter.activeRun != nil || items.last?.isStreaming == true)
    }

    fileprivate func holdReply(at point: CGPoint) {
        guard followsLatest, liveReply, let index = list.indexPathForItem(at: point),
              let cell = list.cellForItem(at: index) as? TimelineCell,
              cell.hitsReply(at: point, in: list) || cell.link(at: point, in: list) != nil else { return }
        holdPosition()
    }

    private func holdPosition() {
        beginReading()
        rememberPosition()
        onReadingStopped?()
    }

    // Grow from the bottom to keep the top line still. A floating button
    // can hide a link or the sender of the message under the reader's finger.
    private func updateLatest(jump: Bool = false) {
        // Changing the viewport in the middle of a pan also moves its stopping point.
        guard jump || (!list.isDragging && !list.isDecelerating) else { return }
        let remaining = layout.frames.height + list.contentInset.bottom - list.bounds.maxY
        // Keep a held reply reachable after it finishes. In idle history,
        // a few points of movement shouldn't cost a whole row on the cover.
        let threshold = liveReply || latest != nil ? 4 : min(100, viewport.height / 3)
        guard !followsEnd, !rows.isEmpty, findSession == nil, restoring == nil, remaining > threshold else {
            guard let latest else { return }
            latest.removeFromSuperview()
            self.latest = nil
            listBottom.isActive = true
            view.layoutIfNeeded()
            return
        }
        guard latest == nil else { return }
        var config = UIButton.Configuration.plain()
        config.title = String(localized: "Jump to latest message")
        config.baseForegroundColor = .appAccent
        config.buttonSize = .small
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.scrollToBottom()
        })
        button.accessibilityIdentifier = "thread.latest"
        button.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(button)
        listBottom.isActive = false
        let height = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        height.priority = .defaultHigh
        NSLayoutConstraint.activate([
            button.topAnchor.constraint(equalTo: list.bottomAnchor),
            button.leadingAnchor.constraint(equalTo: list.leadingAnchor),
            button.trailingAnchor.constraint(equalTo: list.trailingAnchor),
            button.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            button.heightAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.heightAnchor, multiplier: 0.5),
            height,
        ])
        latest = button
        view.layoutIfNeeded()
    }

    // Collect only on demand. The menu holds these links still while the reply grows.
    var visibleFileLinks: [URL] {
        list.indexPathsForVisibleItems.sorted().flatMap { index in
            (list.cellForItem(at: index) as? TimelineCell)?.visibleFileLinks(in: list) ?? []
        }
    }

    var readingAction: UIAction? {
        let pause = liveReply && followsLatest
        guard pause || (!followsEnd && !rows.isEmpty) else { return nil }
        let name = pause ? String(localized: "Pause auto-scroll") : String(localized: "Jump to latest message")
        let run = filter.activeRun
        let action = UIAction(title: name, image: UIImage(systemName: pause ? "pause.fill" : "arrow.down"),
                              identifier: pause ? .pauseFollow : nil) { [weak self] _ in
            guard let self else { return }
            if pause {
                guard liveReply, filter.activeRun == run else { return }
                holdPosition()
            } else { scrollToBottom() }
        }
        if pause { action.accessibilityHint = String(localized: "The reply keeps streaming.") }
        return action
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        syncReadingAloud()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        preparingOutput = nil
        detachReadingAloud()
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        guard let findSession else { return }
        let safe = view.safeAreaLayoutGuide.layoutFrame.insetBy(dx: 8, dy: 0)
        guard !safe.isEmpty else { return }
        let height = findSession.sizeThatFits(safe.size).height
        findSession.frame = CGRect(x: safe.minX, y: safe.minY, width: safe.width, height: height)
        listTop.constant = findSession.frame.maxY
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let size = list.bounds.size
        let category = traitCollection.preferredContentSizeCategory
        let searchHeight = moreResults.map { max(44, $0.bounds.height) + 8 } ?? 0
        let top = findSession == nil ? view.safeAreaInsets.top : 0
        let insets = UIEdgeInsets(top: top + 6 + searchHeight, left: 0, bottom: 10, right: 0)
        let remeasure = viewport.width != size.width || metrics.category != category || metrics.sizes != sizes
            || metrics.previews != (thumbnail != nil) || metrics.workspacePreviews != (workspaceThumbnail != nil)
        guard !updating, size.width > 0, size.height > 0,
              viewport != size || remeasure || list.contentInset != insets else { return }
        defer { keepMatchVisible() }
        let initial = viewport == .zero
        viewport = size
        updating = true
        list.contentInset = insets
        list.verticalScrollIndicatorInsets = insets
        updating = false
        guard remeasure else { applyPosition(); return }
        let next = TimelineMetrics(width: size.width, category: category, previews: thumbnail != nil,
                                   workspacePreviews: workspaceThumbnail != nil, sizes: sizes)
        guard initial || next != metrics else { applyPosition(); return }
        reflow = followsEnd || restoring != nil ? nil : readingAnchor
        metrics = next
        updateSearch()
        readyWindow = nil
        if initial { rebuild(); return }
        // Install known heights before moving the reader. Applying the old
        // frames first would rewrap the same visible cells twice during a fold.
        var reused: [Int] = []
        for (id, previous) in previousWidths where previous.metrics == metrics {
            guard let index = indices[.item(id)], rows[index].body(in: items)?.revision == previous.revision else { continue }
            previousWidths[id] = texts.updateValue(previous, forKey: id)
            reused.append(index)
        }
        refresh(measured: reused, reposition: true)
    }

    func reset() {
        detachReadingAloud()
        closeOutput()
        findSession?.close()
        lastQuery = nil
        restoring = nil
        rendering?.cancel()
        rendering = nil
        resumeText.removeAll()
        texts.removeAll()
        previousWidths.removeAll()
        evictedHeights.removeAll()
        readyWindow = nil
        open.removeAll()
        anchor = nil
        question = nil
        reflow = nil
        followsEnd = true
        jumping = false
        requestedEarlier = false
        openingSteps = nil
        display([])
    }

    @objc private func updateVisibility() {
        filter.mode = .current
        rebuild()
    }

    func display(_ detail: ThreadDetail, loading: TimelineRequest? = nil, animateFollow: Bool = false) {
        let follow = animateFollow && followingLivePage && !jumping && !list.isTracking && !list.isDecelerating &&
            !UIAccessibility.isReduceMotionEnabled
        if follow { jumping = true }
        display(detail.items, hasEarlier: detail.hasMoreHistory, cursor: detail.historyCursor, gaps: detail.historyGaps,
                loading: loading, isCached: detail.isCached,
                order: detail.timelineOrder, snapshot: detail.timelineSnapshot, visibilityRevision: detail.visibilityRevision,
                activeRun: detail.thread.isRunning ? detail.thread.activeRunId : nil)
        if follow {
            let delta = bottom - list.contentOffset.y
            jumping = followsLatest && delta > 1 && delta < viewport.height
            if followsLatest { list.setContentOffset(CGPoint(x: 0, y: bottom), animated: jumping) }
        }
    }

    func display(_ items: [TimelineItem], hasEarlier: Bool = false, cursor: String? = nil,
                 gaps: [HistoryGap] = [], loading: TimelineRequest? = nil,
                 isCached: Bool = false, order: UUID? = nil, snapshot: UUID? = nil,
                 visibilityRevision: TimelineVisibilityRevision = .init(), activeRun: String? = nil) {
        // Reconnecting can replace pages already read with just the newest
        // messages. Capture the old entry before replacing its index.
        if let snapshot, self.snapshot != nil, self.snapshot != snapshot {
            requestedPages = nil
            if !followsEnd, findSession?.isSeeking != true, let saved = bookmark, saved.anchor != nil {
                restoring = saved
            }
        }
        let previousCount = self.items.count
        let top = hasEarlier ? (cursor ?? items.first?.id ?? "") : nil
        let samePrefix = order != nil && self.order == order && pages.top == top && pages.gaps == gaps &&
            previousCount > 0 && previousCount <= items.count
        defer {
            if followsLatest { finishQuestion() }
            if !followsEnd { updateLatest() }
            if speech != nil || ReadAloud.currentReply != nil { syncReadingAloud() }
        }
        if let output, let index = indices[output.row] {
            let before = rows[index].body(in: self.items)
            let after = samePrefix ? rows[index].body(in: items) : items.first { $0.id == before?.id }
            if before !== after, after?.attachments.first != output.file || after?.raw != before?.raw {
                closeOutput(output)
            }
        }
        let updateIndex = messageIndex != nil && (!samePrefix || previousCount != items.count ||
            self.loading != loading || self.isCached != isCached)
        let visibilityChanged = visibilityRevision.changed(from: self.visibilityRevision, in: filter.mode)
        let changedRun = filter.activeRun != activeRun
        // Leave room for the first lines of a new answer without moving its links.
        // A reconnect, a correction or a page of older history is not a new question.
        if self.snapshot != snapshot {
            question = nil
        } else if samePrefix, followingLivePage, !isCached, let activeRun,
                  let prompt = items[(changedRun ? previousCount - 1 : previousCount)...].last(where: {
                      $0.kind == .user && $0.runId == activeRun && $0.steer == nil
                  }) {
            // The keyboard can still be animating the old bottom offset. Adding
            // that translation to the new one puts the question above the screen.
            if !list.isTracking && !list.isDecelerating {
                list.layer.removeAnimation(forKey: "bounds.origin")
            }
            question = .item(prompt.id)
        }
        let answersChanged = filter.mode == .zen && (changedRun ||
            (previousCount < items.count && items[previousCount...].contains { $0.kind == .assistant && ($0.runId == nil || $0.runId != activeRun) }))
        self.visibilityRevision = visibilityRevision
        filter.activeRun = activeRun
        if samePrefix, previousCount == items.count, !visibilityChanged, !changedRun,
           self.snapshot == snapshot, self.loading == loading, self.isCached == isCached,
           canKeepRenderedRows(for: items) {
            self.items = items
            return
        }
        if pages.top != top || (self.loading != nil && loading == nil) { requestedEarlier = false }
        // Only snapshots and history pages carry deferred work. Live appends and
        // token edits can keep the same boundaries without scanning the thread.
        if !samePrefix { pages = TimelinePages(items: items, top: top, gaps: gaps) }
        self.items = items
        self.order = order
        self.snapshot = snapshot
        self.loading = loading
        self.isCached = isCached
        defer { if updateIndex { updateMessageIndex() } }
        updateSearch()
        readyWindow = nil
        guard viewport != .zero else { return }
        if !samePrefix || visibilityChanged || answersChanged {
            rebuild()
        } else if previousCount < items.count {
            appendRows(from: previousCount)
        } else {
            refresh()
        }
    }

    // An edit outside the measured window needs no UIKit work until scrolling reaches it.
    // A group draws its last step. Sender titles can change independently of the message.
    private func canKeepRenderedRows(for next: [TimelineItem]) -> Bool {
        guard findSession == nil, restoring == nil, reflow == nil, let readyWindow, readyWindow == nearby else { return false }
        for row in rows[readyWindow] {
            guard let index = row.range.last else { continue }
            if items[index] !== next[index] || items[index].sender?.source != nil { return false }
        }
        return true
    }

    private func appendRows(from offset: Int) {
        filter.append(items[offset...])
        let count = rows.count
        let last = rows.last?.id
        let insertedHeader = TimelineRow.append(items, from: offset, open: &open, to: &rows, filter: filter, pages: pages)
        if let last, rows[count - 1].id != last {
            indices[last] = nil
            indices[rows[count - 1].id] = count - 1
            layout.frames.resize([count - 1: height(for: rows[count - 1])])
        }
        installRows(from: count, insertedHeader: insertedHeader)
    }

    private func installRows(from count: Int, insertedHeader: Bool = false) {
        var inserted: [IndexPath] = []
        for index in count..<rows.count {
            indices[rows[index].id] = index
            layout.frames.append(height(for: rows[index]))
            let position = insertedHeader && index == count ? index - 1 : index
            inserted.append(IndexPath(item: position, section: 0))
        }
        if !inserted.isEmpty { applyPosition(.insert(inserted)) }
        refresh()
    }

    private func rebuild() {
        readyWindow = nil
        if let pending = openingSteps, let first = items.firstIndex(where: { $0.id == pending.id }),
           items[first].raw["deferredWork"]["cursor"].string != pending.cursor {
            openingSteps = nil
            // A partial page still has a control after the first step. The new
            // group starts on the other side of that control.
            let start = pages.controls[first + 1] == nil ? first : first + 1
            if items.indices.contains(start), items[start].isStep {
                open.insert(.group(items[start].id))
            }
        }
        filter = TimelineFilter(filter.mode, items: items, activeRun: filter.activeRun, revealed: filter.revealed)
        defer { if speech != nil || ReadAloud.currentReply != nil { syncReadingAloud() } }
        let next = TimelineRow.build(items, earlier: pages.top != nil, open: &open, filter: filter, pages: pages)
        if let output, !next.contains(where: { $0.id == output.row }) {
            self.output = nil
            output.stop()
        }
        let oldCount = rows.count
        var start = 0
        while start < min(oldCount, next.count), rows[start].id == next[start].id { start += 1 }
        if start == oldCount, start > 0 {
            rows = next
            installRows(from: oldCount)
            return
        }
        // Keep both sides of a filled gap alive, including any selected text.
        var end = oldCount
        var nextEnd = next.count
        while end > start, nextEnd > start, rows[end - 1].id == next[nextEnd - 1].id {
            end -= 1
            nextEnd -= 1
        }
        rows = next
        indices = Dictionary(uniqueKeysWithValues: rows.enumerated().map { ($0.element.id, $0.offset) })
        restoreVisibleText()
        layout.frames = TimelineFrames(heights: rows.map { height(for: $0) })
        if (start > 0 || end < oldCount), end - start <= 3 {
            applyPosition(.history(remove: start..<end, insert: start..<nextEnd))
            configureVisibleCells()
        } else {
            applyPosition(.reload)
        }
    }

    private func height(for row: TimelineRow) -> CGFloat {
        let item = row.body(in: items)
        if item?.kind == .system, header(for: row)?.disclosure == .collapsed { return metrics.actionHeight }
        let text = item.flatMap { texts[$0.id] ?? resumeText[$0.id] }
        let extra = extraHeight(row)
        // Reverting a tall row to its estimate during a cache miss would clamp
        // the reading offset before the worker can restore the measured height.
        if text == nil, let item, !item.text.isEmpty, let height = evictedHeights[item.id] { return height + extra }
        return row.height(in: items, metrics: metrics, text: text) + extra
    }

    private func reply(for row: TimelineRow) -> TimelineItem? {
        guard let item = row.body(in: items), item.kind == .assistant, !item.isStreaming, !item.text.isEmpty,
              item.runId != nil || isCached, filter.isLastReply(item) else { return nil }
        return item
    }

    private func extraHeight(_ row: TimelineRow) -> CGFloat {
        if let output, output.row == row.id { return output.height }
        // Leave the final line clear of Jump when the reader touches a growing reply.
        // The completed reply's actions take the same space.
        if row.range.upperBound == items.count, let item = row.body(in: items), item.kind == .assistant,
           !item.text.isEmpty, item.isStreaming || (item.runId != nil && item.runId == filter.activeRun) {
            return metrics.actionHeight
        }
        return reply(for: row) == nil ? 0 : metrics.actionHeight
    }

    private func toggleOutput(_ row: TimelineRow.ID, file: JSON) {
        guard let index = indices[row], let item = rows[index].body(in: items),
              item.attachments.first == file, let makeOutput else { return }
        let previous = output
        if previous?.row == row { closeOutput(); return }
        guard let next = makeOutput(item) else { return }
        beginReading()
        previous?.stop()
        next.prepare(preparingOutput)
        preparingOutput = nil
        output = next
        let changed = [previous?.row, row].compactMap { $0 }.compactMap { indices[$0] }
        refresh(measured: changed)
        next.attach(to: self)
        revealRow(at: index)
    }

    private func revealRow(at index: Int) {
        // Show the expanded content without moving its title above the reading area.
        let top = layout.frames.top(index) - list.contentInset.top
        let bottom = layout.frames.top(index) + layout.frames.height(index) - viewport.height + list.contentInset.bottom
        let target = min(top, bottom)
        if target > list.contentOffset.y { jump(to: target) }
    }

    func resizeOutput(_ current: InlineOutput, reveal: Bool = false) {
        guard output === current, let index = indices[current.row] else { return }
        refresh(measured: [index])
        if reveal, !list.isTracking, !list.isDecelerating, current.view.window != nil { revealRow(at: index) }
    }

    func closeOutput(_ current: InlineOutput? = nil) {
        guard let output, current == nil || current === output else { return }
        self.output = nil
        output.stop()
        if let index = indices[output.row] { refresh(measured: [index]) }
    }

    private var bottom: CGFloat {
        max(-list.contentInset.top, layout.height + list.contentInset.bottom - viewport.height)
    }

    // Space under a growing reply keeps its links still. Once it finishes, let
    // history fill the page again without moving a passage held by the reader.
    private func finishQuestion() {
        guard question != nil, !liveReply, !list.isTracking, !list.isDecelerating else { return }
        question = nil
        if layout.minimumHeight > layout.frames.height { applyPosition() }
        else { layout.minimumHeight = 0 }
    }

    private func rememberPosition(at requested: CGFloat? = nil) {
        recordedOffset = list.contentOffset.y
        // Adding or removing Jump can immediately resize the list. Save the new anchor first.
        defer { updateLatest() }
        if let speech {
            if let cell = visibleCell(for: .item(speech.item.id)), let rect = cell.spokenRect {
                speech.bar.away = !list.bounds.inset(by: list.contentInset).intersects(cell.convert(rect, to: list))
            } else {
                speech.bar.away = speech.player.word != nil
            }
        }
        if tracksRowViewport {
            tracksRowViewport = false
            for case let cell as TimelineCell in list.visibleCells {
                if let index = list.indexPath(for: cell)?.item { updateViewport(cell, at: index) }
            }
        }
        let offset = (requested ?? list.contentOffset.y) + list.contentInset.top
        let rect = CGRect(x: 0, y: offset, width: 1, height: viewport.height)
        if let index = layout.frames.rows(in: rect).first(where: { !rows[$0].range.isEmpty }) {
            let distance = offset - layout.frames.top(index)
            anchor = Anchor(id: rows[index].id, offset: distance, fraction: distance / layout.frames.height(index))
        } else {
            anchor = nil
        }
    }

    private func index(for id: TimelineRow.ID, nearest: Bool = false) -> Int? {
        if let index = indices[id] { return index }
        // Prepending can merge adjacent work groups and replace their IDs.
        switch id {
        case .history, .gap, .work: return nil
        case .item(let item), .group(let item):
            guard let position = items.firstIndex(where: { $0.id == item }) else { return nil }
            if let exact = rows.firstIndex(where: { $0.range.contains(position) }) { return exact }
            guard nearest else { return nil }
            return rows.firstIndex { !$0.range.isEmpty && $0.range.lowerBound > position }
                ?? rows.lastIndex { !$0.range.isEmpty }
        }
    }

    private enum Changes {
        case reload
        case insert([IndexPath])
        case history(remove: Range<Int>, insert: Range<Int>)
    }

    // A reader owns the first visible row. Only an explicit move back to the
    // end restores following. Never infer intent from a measurement correction.
    private func applyPosition(_ changes: Changes? = nil) {
        updating = true
        if let question, let index = indices[question] {
            let space = viewport.height - list.contentInset.top - list.contentInset.bottom
            layout.minimumHeight = layout.frames.top(index) + space
        } else {
            layout.minimumHeight = 0
        }
        var target = list.contentOffset.y
        var lineTarget: (Int, TimelineCell.ReadingLine)?
        let saved = restoring?.anchor
        let position = saved ?? reflow ?? anchor
        if saved == nil && followsEnd {
            if !jumping { target = bottom }
        } else if let position, let index = index(for: position.id, nearest: true) {
            followsEnd = false
            let row = rows[index]
            let height = layout.frames.height(index)
            let proportional = restoring.map { $0.width != metrics.width } ?? (reflow != nil)
            let distance = proportional && position.offset > 0 ? position.fraction * height : position.offset
            let sameRow = row.matchesAnchor(position.id, in: items)
            target = layout.frames.top(index) + (sameRow ? min(distance, height - 1) : 0) - list.contentInset.top
            if saved != nil || reflow != nil {
                let body = row.body(in: items)
                let measured = body.flatMap { texts[$0.id] }
                // TextKit has already rewrapped the visible text. Anchor that first frame too.
                if sameRow, measured != nil, let line = position.line { lineTarget = (index, line) }
                if body?.text.isEmpty != false || (measured?.metrics == metrics && measured?.revision == body?.revision) {
                    if !isCached { restoring = nil }
                    reflow = nil
                }
            }
        } else {
            reflow = nil
            if followsEnd && !jumping { target = bottom }
        }
        // Dismissing the keyboard can move the bottom above the requested line.
        // Keep that line for the next resize, even while UIKit clamps the offset.
        var requested = target
        let top = -list.contentInset.top
        if list.isDragging || list.isDecelerating {
            // A streamed token can change the content size mid-bounce. Preserve
            // UIKit's elastic distance until the user's gesture settles.
            let previousBottom = max(top, list.contentSize.height + list.contentInset.bottom - viewport.height)
            let stretch = followsEnd ? max(0, list.contentOffset.y - previousBottom) : 0
            target = max(min(top, list.contentOffset.y), min(bottom, target)) + stretch
        } else {
            target = max(top, min(bottom, target))
        }
        UIView.performWithoutAnimation {
            switch changes {
            case .reload:
                list.reloadData()
                if target != list.contentOffset.y { list.contentOffset.y = target }
            case .insert(let paths):
                list.insertItems(at: paths)
            case .history(let remove, let insert):
                // Give UIKit the final viewport before it requests cells for the new page.
                layout.historyOffset = target
                list.performBatchUpdates {
                    list.deleteItems(at: remove.map { IndexPath(item: $0, section: 0) })
                    list.insertItems(at: insert.map { IndexPath(item: $0, section: 0) })
                }
                layout.historyOffset = nil
            case nil:
                // UIKit applies this delta to the in-flight pan or deceleration.
                layout.adjustOffset(by: target - list.contentOffset.y)
            }
            list.layoutIfNeeded()
            if (changes != nil || !jumping), abs(list.contentOffset.y - target) > 0.5 {
                list.contentOffset.y = target
                list.layoutIfNeeded()
            }
            if let (index, line) = lineTarget,
               let cell = list.cellForItem(at: IndexPath(item: index, section: 0)) as? TimelineCell {
                configure(cell, at: index)
                if let offset = cell.offset(for: line) {
                    // Narrowing can put this line below the old cell's bottom. Let the
                    // rewrapped text extend the row until the worker returns its final size.
                    let extra = reflow == nil ? 0 : cell.overflowHeight
                    if extra > 0 { layout.frames.resize([index: layout.frames.height(index) + extra]) }
                    requested = layout.frames.top(index) + offset - list.contentInset.top
                    let delta = max(top, min(bottom, requested)) - list.contentOffset.y
                    if extra > 0 || abs(delta) > 0.5 {
                        layout.adjustOffset(by: delta)
                        list.layoutIfNeeded()
                    }
                }
            }
        }
        updating = false
        rememberPosition(at: !followsEnd && requested > bottom ? requested : nil)
        // Two narrow lines can merge when unfolding. Keep the original word
        // until the reader scrolls, so folding back selects the same line.
        if let position, anchor?.id == position.id { anchor?.line = position.line }
        renderNearby()
        if !isCached, !items.isEmpty, let saved = restoring, let id = saved.anchor?.id, index(for: id, nearest: true) == nil {
            guard let request = pages.request(for: saved.entryID, ordinal: saved.ordinal, run: saved.run) else {
                restoring = nil
                return
            }
            if loading == nil, requestedPages != pages {
                requestedPages = pages
                load(request)
            }
        }
    }

    func showMessageIndex() {
        guard presentedViewController == nil else { return }
        let index = MessageIndexController(style: .plain)
        messageIndex = index
        index.select = { [weak self] id in
            if let id { self?.jumpToMessage(id) }
            else { self?.scrollToBottom() }
        }
        index.loadEarlier = { [weak self] in self?.load($0) }
        updateMessageIndex()
        let nav = UINavigationController(rootViewController: index)
        nav.sheetPresentationController?.detents = [.medium(), .large()]
        nav.sheetPresentationController?.prefersGrabberVisible = true
        present(nav, animated: true)
    }

    private func updateMessageIndex() {
        guard let messageIndex else { return }
        let row = followsEnd ? nil : anchor.flatMap { index(for: $0.id) }
        let end = row.map { rows[$0].range.upperBound } ?? items.count
        let current = items[..<end].last { $0.kind == .user }
        messageIndex.update(items, current: current?.id, pages: isCached ? TimelinePages() : pages, loading: loading)
    }

    func jumpToMessage(_ id: String) {
        if indices[.item(id)] == nil, filter.mode != .showAll, items.contains(where: { $0.id == id }) {
            filter.revealed = id
            rebuild()
        }
        guard let index = indices[.item(id)] else { return }
        beginReading()
        jump(to: layout.frames.top(index) - list.contentInset.top)
        onReadingStopped?()
        UIAccessibility.post(notification: .layoutChanged, argument: list.cellForItem(at: IndexPath(item: index, section: 0)))
    }

    private func jump(to requested: CGFloat) {
        // A short reply can clamp a jump to the bottom. Keep the requested line
        // as the reply grows, without mistaking the jump for a drag to the end.
        updating = true
        let target = max(-list.contentInset.top, min(bottom, requested))
        list.setContentOffset(CGPoint(x: 0, y: target), animated: false)
        list.layoutIfNeeded()
        updating = false
        rememberPosition(at: requested > bottom ? requested : nil)
        renderNearby()
    }

    func followAfterSend(from readingAtSend: Bookmark? = nil) {
        // Show a new turn sent from history unless the reader moved while the host confirmed it.
        guard restoring == nil, findSession == nil, !list.isTracking, !list.isDecelerating,
              followsEnd || (readingAtSend != nil && readingAtSend == bookmark) else { return }
        scrollToBottom()
    }

    func scrollToBottom(animated: Bool = true) {
        beginReading()
        finishQuestion()
        followsEnd = true
        jumping = animated && !UIAccessibility.isReduceMotionEnabled && bottom - list.contentOffset.y > 1
        if latest != nil {
            // Resolve the taller page first. The old scroll height would overshoot the last line.
            updateLatest(jump: true)
            if bottom - list.contentOffset.y <= 1 { jumping = false }
        }
        if jumping && bottom - list.contentOffset.y > viewport.height * 2 {
            list.contentOffset.y = bottom - viewport.height
        }
        list.setContentOffset(CGPoint(x: 0, y: bottom), animated: jumping)
        onReadingStopped?()
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        beginReading()
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        beginReading()
        return true
    }

    private func beginReading(followingMatch: Bool = false) {
        output?.revealWhenReady = false
        if speech != nil {
            scrolledDuringSpeech = CACurrentMediaTime()
            pendingSpeechJump = false
        }
        findSession?.followsMatch = followingMatch
        pendingMatch = false
        restoring = nil
        jumping = false
        followsEnd = false
        reflow = nil
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        guard !updating, viewport != .zero, viewport == list.bounds.size, list.contentOffset.y != recordedOffset else { return }
        if list.isDragging || list.isDecelerating || (!jumping && !list.isTracking) {
            reflow = nil
            followsEnd = bottom - list.contentOffset.y <= 1
        }
        rememberPosition()
        renderNearby()
        if !followsEnd, list.contentOffset.y + list.contentInset.top < viewport.height * 0.45,
           !requestedEarlier, (list.isDragging || list.isDecelerating) {
            load(.earlier)
        }
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { finishScroll() }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { finishScroll() }

    private func finishScroll() {
        if followsEnd || list.bounds.maxY <= layout.frames.height + list.contentInset.bottom { finishQuestion() }
        updateLatest()
        onReadingStopped?()
    }

    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) { onReadingStopped?() }

    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
        guard jumping else { return }
        jumping = false
        applyPosition()
    }

    private func load(_ request: TimelineRequest) {
        guard !isCached, loading == nil else { return }
        if request == .earlier {
            guard pages.top != nil else { return }
            requestedEarlier = true
        }
        onLoadEarlier?(request)
    }

    private var nearby: Range<Int> {
        layout.frames.rows(in: list.bounds.insetBy(dx: 0, dy: -viewport.height * 2))
    }

    private func refresh(measured: [Int] = [], reposition: Bool = false) {
        var heights: [Int: CGFloat] = [:]
        let window = nearby
        for index in measured where !window.contains(index) {
            let height = height(for: rows[index])
            if height != layout.frames.height(index) { heights[index] = height }
        }
        for index in window {
            let height = height(for: rows[index])
            if height != layout.frames.height(index) { heights[index] = height }
        }
        if reposition || !heights.isEmpty || restoring != nil || reflow != nil {
            layout.frames.resize(heights)
            applyPosition()
        }
        configureVisibleCells()
        jumpToMatchIfReady()
        renderNearby()
    }

    private func configureVisibleCells() {
        for case let cell as TimelineCell in list.visibleCells {
            if let index = list.indexPath(for: cell)?.item { configure(cell, at: index) }
        }
    }

    func refreshSignInNotices(for target: MCPSignInNotice) {
        guard isViewLoaded, viewport != .zero else { return }
        var resolved: [Int] = []
        let previousCount = open.count
        for index in rows.indices {
            let row = rows[index]
            guard let item = row.body(in: items), item.kind == .system, let notice = MCPSignInNotice(item),
                  notice.thread == target.thread, notice.server.utf8.elementsEqual(target.server.utf8),
                  signInHeader?(notice)?.disclosure == .collapsed else { continue }
            // A saved disclosure can predate this sign-in, even on an older page.
            if open.remove(row.id) != nil {
                restoring?.open.remove(row.id)
                rows[index] = TimelineRow(id: row.id, range: row.range, expanded: false)
            }
            resolved.append(index)
        }
        refresh(measured: resolved)
        if open.count != previousCount { onReadingStopped?() }
    }

    func refreshReplyActions() {
        guard isViewLoaded else { return }
        for case let cell as TimelineCell in list.visibleCells {
            guard let index = list.indexPath(for: cell)?.item else { continue }
            cell.clearActions()
            if let item = rows[index].body(in: items), item.kind == .system, item.raw["mcpSignIn"] != .null {
                configure(cell, at: index)
            } else {
                configureActions(cell, row: rows[index])
            }
        }
    }

    // One worker drains the latest viewport, visible rows first. If a token
    // arrives during layout, show the completed version and skip superseded edits.
    private func renderNearby() {
        guard rendering == nil, !rows.isEmpty else { return }
        let window = nearby
        guard readyWindow != window else { return }
        let visible = layout.frames.rows(in: list.bounds)
        var batch: [TimelineItem] = []
        for range in [visible, window] {
            for index in range {
                guard let item = rows[index].body(in: items), !item.text.isEmpty else {
                    // A collapsed step has no text measurement to refresh its Dynamic Type height.
                    if height(for: rows[index]) != layout.frames.height(index) { refresh(); return }
                    continue
                }
                if let text = texts[item.id], text.revision == item.revision, text.metrics == metrics {
                    // An offscreen turn can finish or gain another reply without changing this text.
                    if item.kind == .assistant, height(for: rows[index]) != layout.frames.height(index) { refresh(); return }
                    continue
                }
                batch.append(item)
                if batch.count == 4 { break }
            }
            // Never make a visible reply wait for an offscreen code block.
            if !batch.isEmpty { break }
        }
        guard !batch.isEmpty else {
            for id in previousWidths.keys where indices[.item(id)].map(window.contains) != true {
                previousWidths[id] = nil
            }
            readyWindow = window
            return
        }
        if texts.count > 192 { trimTextCache(keeping: window) }
        let metrics = self.metrics
        let work = batch.map { ($0, texts[$0.id]) }
        rendering = Task { [weak self] in
            let results = await Task.detached(priority: .userInitiated) {
                work.map { item, previous in
                    autoreleasepool {
                        (item.id, TimelineText(item: item, metrics: metrics, previous: previous))
                    }
                }
            }.value
            guard let self, !Task.isCancelled else { return }
            rendering = nil
            guard self.metrics == metrics else { renderNearby(); return }
            for (id, text) in results {
                evictedHeights[id] = nil
                let previous = texts.updateValue(text, forKey: id)
                previousWidths[id] = previous?.canKeepAlongside(text) == true ? previous : nil
            }
            refresh(measured: results.compactMap { self.indices[.item($0.0)] })
            if pendingSpeechJump, let speech, texts[speech.item.id]?.metrics == metrics { followSpeech(jump: true) }
            // A fast fling can leave the entire batch offscreen.
            for (_, text) in results { _ = text.takeLayout() }
        }
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        preparingOutput = nil
        if let output, !output.fullscreen, output.view.window == nil { closeOutput() }
        resumeText.removeAll()
        previousWidths.removeAll()
        trimTextCache(keeping: nearby, count: texts.count)
    }

    private func trimTextCache(keeping window: Range<Int>, count: Int = 16) {
        let middle = window.lowerBound + window.count / 2
        let candidates = texts.keys.compactMap { id -> (String, Int)? in
            guard let index = indices[.item(id)] else { return (id, .max) }
            return window.contains(index) ? nil : (id, abs(index - middle))
        }
        for (id, _) in candidates.sorted(by: { $0.1 > $1.1 }).prefix(count) {
            if let index = indices[.item(id)] { evictedHeights[id] = layout.frames.height(index) - extraHeight(rows[index]) }
            previousWidths[id] = nil
            texts[id] = nil
        }
    }

    func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int { rows.count }

    func collectionView(_ collectionView: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
        // Keep TextKit's layout when scrolling back and forth between a long
        // command and its reply. A collapsed step can expand in the same cell.
        let row = rows[indexPath.item]
        let reuse: String
        if row.range.count == 1, items[row.range.lowerBound].kind == .tool {
            reuse = "tool"
        } else if row.body(in: items)?.isStreaming == true {
            reuse = "stream"
        } else {
            reuse = "message"
        }
        let cell = collectionView.dequeueReusableCell(withReuseIdentifier: reuse, for: indexPath) as! TimelineCell
        configure(cell, at: indexPath.item)
        return cell
    }

    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        guard let cell = cell as? TimelineCell else { return }
        cell.setDisplayed(true)
        configure(cell, at: indexPath.item)
    }

    func collectionView(_ collectionView: UICollectionView, didEndDisplaying cell: UICollectionViewCell, forItemAt indexPath: IndexPath) {
        if preparingOutput?.cell === cell { preparingOutput = nil }
        if speech != nil { (cell as? TimelineCell)?.showSpeech(nil) }
        (cell as? TimelineCell)?.setDisplayed(false)
    }

    private func header(for row: TimelineRow) -> TimelineRow.Header? {
        if let item = row.body(in: items), item.kind == .system, let notice = MCPSignInNotice(item),
           var header = signInHeader?(notice) {
            if row.expanded, header.disclosure == .collapsed { header.disclosure = .expanded }
            return header
        }
        return row.header(in: items, loading: loading != nil && loading == row.id.request, cwd: cwd)
    }

    private func configure(_ cell: TimelineCell, at index: Int) {
        let row = rows[index]
        var header = header(for: row)
        let item = header?.disclosure == .collapsed ? nil : row.body(in: items)
        cell.openURL = onOpenURL
        cell.openReference = onOpenReference
        cell.fileMenu = fileMenu
        cell.onRead = { [weak self] in self?.beginReading() }
        cell.openAttachment = onOpenAttachment
        if makeOutput != nil, let item, !item.attachments.isEmpty, item.raw["type"] == "dynamic_tool" {
            cell.openAttachment = { [weak self] file, _ in self?.toggleOutput(row.id, file: file) }
            if output == nil, preparingOutput == nil {
                preparingOutput = OutputPage.Preparation(cell: cell, list: list)
            }
        }
        cell.thumbnail = thumbnail
        cell.workspaceThumbnail = workspaceThumbnail
        cell.quote = onQuote
        cell.cite = onCite
        cell.activate = { [weak self] in self?.activate(row.id) }
        let text = item.flatMap { texts[$0.id] }
        if row.id.request != nil { header?.enabled = loading == nil && !isCached }
        cell.openSender = nil
        if let sender = item?.sender, let source = sender.source {
            header = sender.header(threadTitle: senderTitle?(source))
            header?.enabled = onOpenSender != nil
            cell.openSender = { [weak self] in self?.onOpenSender?(source) }
        }
        cell.configure(header: header, item: item, text: text, metrics: metrics, waitForFormatting: followsEnd || restoring != nil,
                       userExpansion: row.userExpansion(in: items, metrics: metrics, text: text))
        cell.showOutput(output?.row == row.id ? output : nil)
        configureActions(cell, row: row)
        if let speech { cell.showSpeech(item === speech.item ? speech.player : nil) }
        if text == nil || text?.hasAccessories == true { updateViewport(cell, at: index) }
        cell.showMatch(item?.id == match?.id ? match : nil)
    }

    private func configureActions(_ cell: TimelineCell, row: TimelineRow) {
        if let item = row.body(in: items), item.kind == .system, item.title != nil, item.status == "failed",
           item.raw["type"] == "error",
           let action = retryAction?(item), action.identifier == .restoreDraft {
            cell.showRecovery(action)
        } else {
            cell.showRecovery(nil)
        }
        cell.showActions(for: reply(for: row)) { reply in
            [copyAction(reply), shareAction(reply), forkAction?(reply, row.range.lowerBound), readAction(reply)].compactMap { $0 }
        }
    }

    private func updateViewport(_ cell: TimelineCell, at index: Int) {
        guard rows.indices.contains(index), let item = rows[index].body(in: items) else { return }
        if let text = texts[item.id] {
            guard text.hasAccessories, text.size.height > metrics.line * 12 else { return }
            cell.bufferAccessories(at: list.bounds.minY - layout.frames.top(index), viewport: viewport.height)
        } else {
            guard let height = evictedHeights[item.id], height > metrics.line * 12 else { return }
            cell.preview(at: list.bounds.minY - layout.frames.top(index), height: height, viewport: viewport.height)
        }
        tracksRowViewport = true
    }

    private func activate(_ id: TimelineRow.ID) {
        guard let index = indices[id] else { return }
        if let request = id.request {
            if case .work(let anchor) = id, loading == nil,
               let cursor = items[rows[index].range.lowerBound - 1].raw["deferredWork"]["cursor"].string {
                openingSteps = (anchor, cursor)
            }
            load(request)
            return
        }
        let row = rows[index]
        let item = items[row.range.lowerBound]
        let disclosure = header(for: row)?.disclosure
        if disclosure == .details {
            if item.raw["type"] == "subagent" { onSelectItem?(item) }
            else { showDetails(item) }
            return
        }
        guard item.kind == .user || disclosure != nil else {
            onSelectItem?(item)
            return
        }
        if !open.insert(id).inserted { open.remove(id) }
        followsEnd = false
        rebuild()
        if item.kind == .system, disclosure == .collapsed, let index = indices[id] {
            revealRow(at: index)
        }
    }

    private func showDetails(_ item: TimelineItem) {
        if let onOpenDetails {
            onOpenDetails(item)
            return
        }
        presentReader(TimelineToolController(item: item, load: loadItem))
    }

    func presentReader(_ detail: TimelineToolController) {
        detail.openAttachment = onOpenAttachment
        detail.onVisibility = onReaderVisibility
        present(detail, animated: true)
    }

    private func copyAction(_ item: TimelineItem) -> UIAction {
        UIAction(title: String(localized: "Copy message"), image: UIImage(systemName: "doc.on.doc")) { action in
            UIPasteboard.general.string = item.textForSharing
            guard let button = action.sender as? UIButton else { return }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            button.setImage(UIImage(systemName: "checkmark"), for: .normal)
            Task { [weak button] in
                try? await Task.sleep(for: .seconds(1.2))
                guard (button?.superview as? ReplyActions)?.revision == item.revision else { return }
                button?.setImage(action.image, for: .normal)
            }
        }
    }

    @objc private func updateReadAloud() {
        canReadAloud = ReadAloudPreferences.enabled
        refreshReplyActions()
    }

    func detachReadingAloud() {
        guard let speech else { return }
        self.speech = nil
        pendingSpeechJump = false
        followsSpeech = false
        speech.bar.removeFromSuperview()
        refreshSpeaker(for: speech.item)
        // Linked, read-only timelines have no workspace playback controls.
        if speech.player.reply == nil { speech.player.stop() }
    }

    func syncReadingAloud() {
        guard viewport != .zero, findSession == nil, let chat = parent as? ChatController,
              chat.isChatVisible, chat.workspace?.canReadAloud == true,
              let player = ReadAloud.currentReply, let reply = player.reply,
              reply.machine == chat.environment.id, reply.thread == chat.threadID,
              let index = indices[.item(reply.id)], let item = rows[index].body(in: items) else {
            if speech?.player.reply != nil { detachReadingAloud() }
            return
        }
        if speech?.player === player, speech?.item === item { return }
        guard reply.matches(item) else {
            // A saved preview may truncate an otherwise unchanged reply.
            if isCached { detachReadingAloud() } else { player.stop() }
            return
        }
        if speech?.player === player {
            speech?.item = item
            refreshSpeaker(for: item)
        } else {
            detachReadingAloud()
            attachReadingAloud(player, to: item)
        }
    }

    private func readAction(_ item: TimelineItem, from offset: Int? = nil) -> UIAction? {
        guard canReadAloud, item.kind == .assistant, !item.isStreaming, item.raw["type"] != "dynamic_tool" else { return nil }
        if let chat = parent as? ChatController, chat.workspace?.canReadAloud != true { return nil }
        if offset == nil, let speech, speech.item === item {
            let player = speech.player
            let title = player.paused ? String(localized: "Resume reading") : String(localized: "Stop reading")
            return UIAction(title: title, image: UIImage(systemName: player.paused ? "play.fill" : "stop.fill")) { [weak player] _ in
                guard let player else { return }
                if player.paused { player.resume() } else { player.stop() }
            }
        }
        let title = offset == nil ? String(localized: "Read aloud") : String(localized: "Read from here")
        return UIAction(title: title, image: UIImage(systemName: "speaker.wave.2")) { [weak self] _ in
            self?.readAloud(item, from: offset ?? 0)
        }
    }

    private func readAloud(_ item: TimelineItem, from offset: Int, includeCode: Bool = false) {
        guard canReadAloud, view.window != nil, let index = indices[.item(item.id)], rows[index].body(in: items) === item,
              let text = texts[item.id], text.revision == item.revision else { return }
        var reply: ReadAloud.Reply?
        if let chat = parent as? ChatController {
            guard chat.isChatVisible, chat.workspace?.canReadAloud == true, let thread = chat.threadID else { return }
            reply = .init(machine: chat.environment.id, thread: thread, id: item.id, text: item.text)
        }
        let skipCode = ReadAloudPreferences.skipCode && !includeCode
        let content = SpokenText(text.string, skipCode: skipCode)
        guard content.next(from: offset) != nil else {
            let code = skipCode && SpokenText(text.string, skipCode: false).next(from: offset) != nil
            let title = code ? String(localized: "Read code blocks in this reply?") : String(localized: "Could not read this response.")
            let alert = paneConfirmation(title: title, cancel: code ? String(localized: "Cancel") : String(localized: "OK"))
            if code {
                alert.addAction(UIAlertAction(title: String(localized: "Read aloud"), style: .default) { [weak self] _ in
                    self?.readAloud(item, from: offset, includeCode: true)
                })
            }
            present(alert, animated: true)
            return
        }
        findSession?.close()
        detachReadingAloud()
        beginReading()
        scrolledDuringSpeech = nil
        followsSpeech = true
        let player = ReadAloud(content, reply: reply, workspace: (parent as? ChatController)?.workspace)
        player.play(from: offset)
        attachReadingAloud(player, to: item)
    }

    private func attachReadingAloud(_ player: ReadAloud, to item: TimelineItem) {
        let bar = ReadAloudBar(player: player) { [weak self] in self?.followSpeech(jump: true) }
        speech = (item, player, bar)
        player.onWord = { [weak self, weak player] _ in
            guard let self, speech?.player === player else { return }
            followSpeech()
        }
        player.onStateChange = { [weak self, weak player] in
            guard let self, let speech, speech.player === player else { return }
            speech.bar.update(speech.player)
            refreshSpeaker(for: speech.item)
        }
        player.onStop = { [weak self, weak player] in
            guard let self, speech?.player === player else { return }
            detachReadingAloud()
        }
        showReadAloudBar?(bar)
        refreshSpeaker(for: item)
        if player.word != nil { bar.away = true }
    }

    private func refreshSpeaker(for item: TimelineItem) {
        guard let cell = visibleCell(for: .item(item.id)), let index = indices[.item(item.id)] else { return }
        cell.showSpeech(speech?.player)
        cell.clearActions()
        configureActions(cell, row: rows[index])
    }

    private func followSpeech(jump requested: Bool = false) {
        guard let speech, findSession == nil, viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive,
              (parent as? ChatController)?.isChatVisible != false,
              let index = indices[.item(speech.item.id)], viewport.height > 0 else { return }
        if requested {
            beginReading()
            followsSpeech = true
            scrolledDuringSpeech = nil
            if visibleCell(for: .item(speech.item.id)) == nil {
                jump(to: layout.frames.top(index) - list.contentInset.top)
            }
            pendingSpeechJump = texts[speech.item.id]?.metrics != metrics
        }
        guard let cell = visibleCell(for: .item(speech.item.id)) else { return }
        cell.updateSpokenWord()
        guard let rect = cell.spokenRect, !list.isTracking, !list.isDecelerating,
              transitionCoordinator?.isInteractive != true else { return }
        let visible = list.bounds.inset(by: list.contentInset)
        let word = rect.offsetBy(dx: 0, dy: layout.frames.top(index))
        speech.bar.away = !visible.intersects(word)
        guard followsSpeech else { return }
        if let last = scrolledDuringSpeech {
            guard CACurrentMediaTime() - last > 3, visible.intersects(word) else { return }
            scrolledDuringSpeech = nil
        }
        guard requested || word.minY < visible.minY + visible.height * 0.2 ||
                word.maxY > visible.maxY - visible.height * 0.2 else { return }
        let target = max(-list.contentInset.top, min(bottom, word.minY - list.contentInset.top - visible.height * 0.4))
        let distance = abs(target - list.contentOffset.y)
        if distance > viewport.height || UIAccessibility.isReduceMotionEnabled {
            jump(to: target)
            speech.bar.away = false
        } else if distance > 1 {
            list.setContentOffset(CGPoint(x: 0, y: target), animated: true)
        }
    }

    private func shareAction(_ item: TimelineItem) -> UIAction {
        UIAction(title: String(localized: "Share"), image: UIImage(systemName: "square.and.arrow.up")) { [weak self] action in
            guard let self, let cell = visibleCell(for: .item(item.id)) else { return }
            let sheet = UIActivityViewController(activityItems: [item.textForSharing], applicationActivities: nil)
            let source = action.sender as? UIButton ?? cell
            sheet.popoverPresentationController?.sourceView = source
            sheet.popoverPresentationController?.sourceRect = source.convert(list.bounds, from: list).intersection(source.bounds)
            present(sheet, animated: true)
        }
    }

    func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemAt indexPath: IndexPath, point: CGPoint) -> UIContextMenuConfiguration? {
        let row = rows[indexPath.item]
        guard case .item = row.id else { return nil }
        let item = items[row.range.lowerBound]
        let cell = collectionView.cellForItem(at: indexPath) as? TimelineCell
        if cell?.hitsCodeAccessory(at: point, in: collectionView) == true || cell?.hitsOutput(at: point, in: collectionView) == true ||
            cell?.hitsActions(at: point, in: collectionView) == true { return nil }
        if let menu = cell?.fileMenu(at: point, in: collectionView) {
            return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in menu }
        }
        let code = cell?.code(at: point, in: collectionView)
        let editor = code.flatMap { source in SourceFileViewController.insertionAction(from: collectionView) { source } }
        let terminal = code.flatMap { ChatController.terminalInsertion(from: collectionView, code: $0) }
        let selectable = row.body(in: items) != nil && header(for: row)?.disclosure != .collapsed
        let spokenStart = canReadAloud && item.kind == .assistant ? cell?.wordStart(at: point, in: collectionView) : nil
        let title = item.createdAt?.formatted(date: .abbreviated, time: .shortened) ?? ""
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            var actions: [UIAction] = []
            if item.kind == .tool || item.raw["type"] == "dynamic_tool" {
                actions.append(UIAction(title: String(localized: "Details"), image: UIImage(systemName: "info.circle")) { [weak self] _ in
                    self?.showDetails(item)
                })
            }
            if let code {
                if let editor { actions.append(editor) }
                if let terminal { actions.append(terminal) }
                actions.append(UIAction(title: String(localized: "Copy code"), image: UIImage(systemName: "chevron.left.forwardslash.chevron.right")) { _ in
                    UIPasteboard.general.string = code
                })
            }
            if !item.text.isEmpty {
                guard let self else { return nil }
                actions.append(copyAction(item))
                if selectable {
                    actions.append(UIAction(title: String(localized: "Select text"), image: UIImage(systemName: "character.cursor.ibeam")) { [weak self] _ in
                        self?.visibleCell(for: .item(item.id))?.selectMessage()
                    })
                }
                if let quote = onQuote {
                    actions.append(UIAction(title: String(localized: "Quote"), image: UIImage(systemName: "text.quote")) { _ in quote(item.text) })
                }
                actions.append(shareAction(item))
                if let action = readAction(item, from: spokenStart) { actions.append(action) }
            }
            if let action = self?.retryAction?(item) { actions.append(action) }
            if let action = self?.forkAction?(item, row.range.lowerBound) { actions.append(action) }
            if item.kind == .user, self?.canRewind?(item) == true, let rewind = self?.onRewind {
                actions.append(UIAction(title: String(localized: "Edit from here"), image: UIImage(systemName: "arrow.uturn.backward")) { _ in rewind(item) })
            }
            return UIMenu(title: title, children: actions)
        }
    }
}

extension TimelineViewController {
    @discardableResult
    func findInThread(_ query: String? = nil, messageID: String? = nil) -> TimelineFindSession {
        loadViewIfNeeded()
        let session = findSession ?? startFind()
        session.show(focus: query == nil)
        if let query {
            restoring = nil
            session.seek(query, messageID: messageID)
        }
        return session
    }

    private func updateSearch() {
        guard viewport != .zero else { return }
        findSession?.update(items: items, metrics: metrics, pages: pages,
                            loadingEarlier: loading != nil, isCached: isCached)
    }

    private func showMoreResults(_ visible: Bool) {
        guard visible != (moreResults != nil) else { return }
        view.setNeedsLayout()
        guard visible else {
            moreResults?.removeFromSuperview()
            moreResults = nil
            return
        }
        var config = UIButton.Configuration.filled()
        config.title = String(localized: "Search older messages")
        config.image = UIImage(systemName: "arrow.up")
        config.imagePadding = 6
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.findSession?.continueSearch()
        })
        button.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(button)
        NSLayoutConstraint.activate([
            button.topAnchor.constraint(equalTo: list.topAnchor, constant: 8),
            button.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
            button.widthAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.widthAnchor, constant: -24),
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        moreResults = button
    }

    private func startFind() -> TimelineFindSession {
        let session = TimelineFindSession()
        session.field.accessibilityIdentifier = "thread.find"
        session.field.text = lastQuery
        session.findEntry = findEntry
        session.loadEarlier = { [weak self, weak session] in
            guard let request = session?.historyRequest else { return }
            self?.load(request)
        }
        session.showMore = { [weak self] in self?.showMoreResults($0) }
        session.onHighlight = { [weak self] in self?.reveal($0, itemID: $1) }
        session.onVisibilityChange = { [weak self] visible in
            guard let self else { return }
            if !visible {
                lastQuery = findSession?.field.text
                findSession?.removeFromSuperview()
                findSession = nil
                listTop.constant = 0
            }
            onFindVisibility?(visible)
            updateLatest()
            if visible { detachReadingAloud() } else { syncReadingAloud() }
        }
        findSession = session
        view.addSubview(session)
        updateSearch()
        return session
    }

    private func reveal(_ result: TimelineMatch?, itemID: String?) {
        match = result
        pendingMatch = false
        let target = result?.id ?? itemID
        if filter.mode != .showAll, filter.revealed != target {
            filter.revealed = target
            rebuild()
        }
        guard findSession?.followsMatch == true, let id = target, let index = index(for: .item(id)) else {
            configureVisibleCells()
            return
        }
        beginReading(followingMatch: true)
        let row = rows[index]
        var changed = false
        if case .group = row.id { changed = open.insert(row.id).inserted }
        if let item = items[row.range].first(where: { $0.id == id }),
           [.user, .tool, .reasoning].contains(item.kind) || header(for: row)?.disclosure == .collapsed {
            changed = open.insert(.item(item.id)).inserted || changed
        }
        if changed { rebuild() }
        guard let destination = indices[.item(id)] else { return }
        jump(to: layout.frames.top(destination) - list.contentInset.top)
        configureVisibleCells()
        pendingMatch = result != nil
        jumpToMatchIfReady()
    }

    // A fold or the keyboard can move the match out of view. A deliberate
    // scroll switches back to the normal reading anchor until the next result.
    private func keepMatchVisible() {
        guard findSession?.followsMatch == true, let match, let index = indices[.item(match.id)] else { return }
        if visibleCell(for: .item(match.id)) == nil {
            jump(to: layout.frames.top(index) - list.contentInset.top)
        }
        pendingMatch = true
        jumpToMatchIfReady()
    }

    private func jumpToMatchIfReady() {
        guard pendingMatch, let match, let index = indices[.item(match.id)],
              texts[match.id]?.metrics == metrics,
              let cell = list.cellForItem(at: IndexPath(item: index, section: 0)) as? TimelineCell,
              let top = cell.matchTop else { return }
        pendingMatch = false
        let visibleHeight = viewport.height - list.contentInset.top - list.contentInset.bottom
        let target = layout.frames.top(index) + top - list.contentInset.top - visibleHeight / 3
        jump(to: target)
    }
}
