import UIKit

final class ReviewDetailViewController: UITableViewController {
    var onChange: (() -> Void)?

    private enum Action {
        case open(URL), chat, diff(String?), compose(ReviewReply), older(JSON?), checks, retry
        case actions, mutation(ReviewMutation), draft(ReviewLineDraft), review
        case guide, file(ReviewLocation), layer(ReviewItem)
        case thread(String), link(String, Bool), watch(ReviewWatch), retryThreads, returnToDraft
    }

    private struct Row {
        let title: String
        var readingID: String?
        var detail: String?
        var markdown: String?
        var reactions: ReviewReactions?
        var editableComment: JSON?
        var symbol: String?
        var action: Action?
    }

    private let rpc: RPCClient
    private let environment: SavedEnvironment
    private var item: ReviewItem
    private var detail: JSON = .null
    private var activity: JSON = .null
    private var sections: [(title: String?, rows: [Row])] = []
    private var task: Task<Void, Never>?
    private var failure: String?
    private var loading = false
    private var compactLinks = false
    private var showsChecks = false
    private var stack: JSON?
    private var writing = false {
        didSet { if !writing { refreshIfNeeded() } }
    }
    private let updates: ReviewUpdates
    private var needsRefresh = false
    private var needsRender = false
    private var visible = false
    private var expandedReplies: [String: Int] = [:]
    // Keep paged comments in place after reacting. The next fresh read replaces these counts.
    private var savedReactions: [String?: ReviewReactions] = [:]
    private let drafts: ReviewDrafts
    private var reviewSection: Int?
    private var guidesEnabled = false
    private var settingsTask: Task<Void, Never>?
    private var linksTask: Task<Void, Never>?
    private var openingThread: Task<Void, Never>?
    private var linkedThreads: [ReviewThread]?
    private var watches: [String: ReviewWatch] = [:]
    private var linksFailure: String?
    private lazy var files = ReviewFileLookup(environmentID: environment.id, reference: item.reference)

    init(rpc: RPCClient, environment: SavedEnvironment, item: ReviewItem, following source: ReviewUpdates? = nil) {
        self.rpc = rpc
        self.environment = environment
        self.item = item
        updates = ReviewUpdates(following: source)
        drafts = ReviewDrafts(environmentID: environment.id, item: item)
        super.init(style: .plain)
        title = item.key
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit {
        task?.cancel()
        settingsTask?.cancel()
        linksTask?.cancel()
        openingThread?.cancel()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        visible = true
        updateLocation()
        if item.kind == .pullRequest, environment.permissions.contains("orchestration:read") {
            updates.start(rpc) { [reference = item.reference] in $0.matches(reference) } refresh: { [weak self] in
                self?.needsRefresh = true
                self?.refreshIfNeeded()
            }
        }
        loadThreads()
        render()
        refreshIfNeeded()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        visible = false
        updates.stop()
        linksTask?.cancel()
    }

    private func refreshIfNeeded() {
        guard visible, !tableView.isDragging, !tableView.isDecelerating else { return }
        if needsRender { render() }
        if needsRefresh, !writing, !loading { load(automatic: true) }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { refreshIfNeeded() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { refreshIfNeeded() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.selfSizingInvalidation = .enabledIncludingConstraints
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        tableView.register(ReviewBodyCell.self, forCellReuseIdentifier: "body")
        tableView.estimatedRowHeight = 80
        navigationItem.largeTitleDisplayMode = .never
        configureLinks()
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.load(refresh: true) }, for: .valueChanged)
        load()
    }

    private var location: String {
        let machine = MachineInbox.name(environment, among: owner?.sessions?.machines.map(\.environment) ?? [])
        let project = item.reference["projectId"].string.flatMap { workspace?.project($0)?.title }
            ?? detail["projectTitle"].string ?? item.reference["repository"].string ?? item.reference["scope"].string
        return [machine, project].compactMap { $0 }.joined(separator: " · ")
    }

    func updateLocation() {
        if #available(iOS 26, *) { navigationItem.subtitle = location }
        else { navigationItem.prompt = location }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let window = view.window else { return }
        let cover = owner?.hasHinge == true && window.bounds.width < 600
        guard cover != compactLinks else { return }
        compactLinks = cover
        configureLinks()
    }

    private func configureLinks() {
        guard let url = item.url else {
            navigationItem.rightBarButtonItems = nil
            return
        }
        let open = UIAction(title: String(localized: "Open in browser"), image: UIImage(systemName: "safari")) { _ in
            UIApplication.shared.open(url)
        }
        let share = UIAction(title: String(localized: "Share…"), image: UIImage(systemName: "square.and.arrow.up")) { [weak self] _ in
            let controller = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            controller.popoverPresentationController?.barButtonItem = self?.navigationItem.rightBarButtonItem
            self?.present(controller, animated: true)
        }
        if compactLinks {
            let links = UIBarButtonItem(image: UIImage(systemName: "link"), menu: UIMenu(children: [open, share]))
            links.accessibilityLabel = String(localized: "Open or Share")
            navigationItem.rightBarButtonItems = [links]
        } else {
            navigationItem.rightBarButtonItems = [UIBarButtonItem(primaryAction: share), UIBarButtonItem(primaryAction: open)]
        }
    }

    private func load(refresh: Bool = false, automatic: Bool = false) {
        task?.cancel()
        updates.willRead()
        needsRefresh = false
        if refresh { loadThreads() }
        if !automatic, item.kind == .pullRequest, environment.permissions.contains("orchestration:read") {
            settingsTask?.cancel()
            settingsTask = Task { [weak self, rpc] in
                let settings = try? await rpc.call("server.getSettings")
                guard !Task.isCancelled, let self else { return }
                let enabled = settings?["reviewGuidesEnabled"].bool == true
                if guidesEnabled != enabled {
                    guidesEnabled = enabled
                    render()
                }
            }
        }
        failure = nil
        loading = true
        if !automatic { render() }
        task = Task { [weak self, rpc, item, expandedReplies] in
            do {
                var reference = item.reference
                if refresh && item.kind == .pullRequest {
                    _ = try await rpc.call("pullRequests.invalidate", ["reference": reference])
                    guard !Task.isCancelled else { return }
                    self?.updates.willRead()
                    self?.needsRefresh = false
                } else if refresh {
                    reference["refresh"] = true
                }
                let detail = try await rpc.call(item.kind.rawValue + ".detail", reference)
                guard !Task.isCancelled else { return }
                if let self, self.detail["headSha"] != detail["headSha"] {
                    files = ReviewFileLookup(environmentID: environment.id, reference: item.reference)
                }
                self?.detail = detail
                self?.updateLocation()
                self?.savedReactions.removeAll()
                var entry = detail
                if entry["host"] == .null { entry["host"] = item.reference["host"] }
                if let updated = ReviewItem(entry, kind: item.kind), updated.reference == item.reference {
                    self?.item = updated
                    if updated.url != item.url { self?.configureLinks() }
                }
                if item.kind == .pullRequest {
                    self?.stack = nil
                    if !automatic { self?.render() }
                    async let activity = Self.readActivity(rpc: rpc, reference: item.reference, expanded: expandedReplies)
                    if detail["capabilities"]["stacks"].bool == true {
                        let stack = try? await rpc.call("pullRequests.stack", reference)
                        guard !Task.isCancelled else { return }
                        self?.stack = stack
                    }
                    let result = try await activity
                    guard !Task.isCancelled else { return }
                    self?.activity = result
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.failure = error.localizedDescription
            }
            self?.loading = false
            self?.refreshControl?.endRefreshing()
            self?.render()
            self?.refreshIfNeeded()
        }
    }

    private nonisolated static func readActivity(rpc: RPCClient, reference: JSON, expanded: [String: Int]) async throws -> JSON {
        var result = try await rpc.call("pullRequests.activity", reference)
        guard !expanded.isEmpty else { return result }
        for key in ["overviewThreads", "reviewThreads"] {
            guard var threads = result[key].array else { continue }
            for i in threads.indices {
                guard let id = threads[i]["id"].string, let count = expanded[id] else { continue }
                for _ in 0..<count {
                    guard let cursor = threads[i]["nextCommentsCursor"].string else { break }
                    try Task.checkCancellation()
                    var payload = reference
                    payload["threadId"] = .string(id)
                    payload["cursor"] = .string(cursor)
                    let page = try await rpc.call("pullRequests.threadComments", payload)
                    appendReplies(page, to: &threads[i])
                    if threads[i]["nextCommentsCursor"].string == cursor { break }
                }
            }
            result[key] = .array(threads)
        }
        return result
    }

    private nonisolated static func appendReplies(_ page: JSON, to thread: inout JSON) {
        thread["comments"] = .array((thread["comments"].array ?? []) + (page["comments"].array ?? []))
        thread["nextCommentsCursor"] = page["nextCursor"]
    }

    private var writable: Bool {
        environment.permissions.contains("source-control:write") &&
            (item.kind == .pullRequest || detail["writable"].bool == true)
    }

    private var canComment: Bool {
        writable && detail["capabilities"]["comment"].bool == true && detail["viewerPermissions"]["comment"].bool == true
    }

    private var access: ReviewAccess { ReviewAccess(detail: detail, writable: writable) }

    private var editableFields: [ReviewField] {
        guard writable else { return [] }
        let capabilities = detail["capabilities"]
        let viewer = detail["viewerPermissions"]
        if item.kind == .issue {
            return [ReviewField.labels, .assignees].filter {
                capabilities[$0.rawValue].bool == true && viewer[$0.rawValue].bool == true
            }
        }
        var fields: [ReviewField] = []
        if capabilities["labels"].bool == true && viewer["labels"].bool != false { fields.append(.labels) }
        if detail["state"] == "open", capabilities["reviewers"]["request"].bool == true,
           capabilities["reviewers"]["listCandidates"].bool == true, viewer["requestReviewers"].bool == true {
            fields.append(.reviewers)
        }
        return fields
    }

    private func render() {
        if tableView.isDragging || tableView.isDecelerating { needsRender = true; return }
        needsRender = false
        let anchor = tableView.readingRow.flatMap { index, y -> (String, CGFloat)? in
            guard sections.indices.contains(index.section), sections[index.section].rows.indices.contains(index.row),
                  let id = sections[index.section].rows[index.row].readingID else { return nil }
            return (id, y)
        }
        let isPR = item.kind == .pullRequest
        let labels = (detail["labels"].array ?? []).compactMap { $0["name"].string }
        let author = detail["author"]["login"].string ?? item.author
        let state = detail["isDraft"].bool == true ? String(localized: "Draft") :
            (detail["state"]["name"].string ?? detail["state"].string?.capitalized ?? item.state)
        var subtitle = [author, state].compactMap { $0 }.joined(separator: " · ")
        if detail["autoMergeEnabled"].bool == true { subtitle += String(localized: " · Auto-merge enabled") }
        if detail["mergeability"] == "conflicting" { subtitle += String(localized: " · Conflicts") }
        if let head = detail["headBranch"].string, let base = detail["baseBranch"].string {
            subtitle += "\n\(head) → \(base)"
        }
        if !labels.isEmpty { subtitle += "\n" + labels.joined(separator: ", ") }
        let people = (detail[isPR ? "reviewers" : "assignees"].array ?? []).compactMap { $0["login"].string }
        if !people.isEmpty {
            subtitle += "\n" + (isPR ? ReviewField.reviewers.title : ReviewField.assignees.title) + " · " + people.joined(separator: ", ")
        }

        var overview = [Row(title: detail["title"].string ?? item.title, detail: subtitle)]
        if !loading && writable && detail["capabilities"]["stacks"].bool == true && stack == nil {
            overview.append(Row(title: String(localized: "Retry stack lookup"), symbol: "arrow.clockwise", action: .retry))
        }
        if access.canEdit || !editableFields.isEmpty || !access.mutations(item: item, stack: stack).isEmpty {
            let title = isPR ? String(localized: "Pull request actions") : String(localized: "Issue actions")
            overview.append(Row(title: title, symbol: "ellipsis.circle", action: .actions))
        }
        if detail["capabilities"]["diff"].bool == true {
            let count = detail["changedFiles"].int ?? 0
            let stats = "+\(detail["additions"].int ?? 0)   −\(detail["deletions"].int ?? 0)"
            overview.append(Row(title: String(localized: "Changed files (\(count))"), detail: stats, symbol: "doc.on.doc", action: .diff(nil)))
        }
        if isPR && guidesEnabled && detail != .null {
            overview.append(Row(title: String(localized: "Review guide"), symbol: "list.number", action: .guide))
        }
        sections = [(nil, overview)]
        addConversations()
        reviewSection = nil
        if isPR {
            let pending = drafts.current
            var rows = pending.comments.map { draft in
                let stale = draft.head != access.head || (draft.startPosition != nil && !access.canSelectLines)
                let label = stale ? String(localized: "Choose a current line") + " · " + draft.location : draft.location
                return Row(title: label, detail: draft.body, symbol: stale ? "exclamationmark.triangle" : "bubble.left", action: .draft(draft))
            }
            let canSubmit = pending.comments.allSatisfy(access.accepts)
            if canSubmit && !access.verdicts.isEmpty {
                rows.append(Row(title: String(localized: "Submit review"), detail: pending.summary.isEmpty ? nil : pending.summary,
                                symbol: "square.and.arrow.up", action: .review))
            }
            if !rows.isEmpty {
                reviewSection = sections.count
                sections.append((String(localized: "Review"), rows))
            }
        }
        let source = isPR ? activity : detail
        let reactions = ReviewReactions(item: item, access: access, source: source)
        let body = detail["body"].string ?? ""
        if !body.isEmpty || reactions != nil {
            sections.append((nil, [Row(title: "", readingID: "body", markdown: body, reactions: reactions)]))
        }
        if isPR {
            if let layers = stack?["layers"].array, !layers.isEmpty {
                let rows = layers.compactMap { layer -> Row? in
                    var entry = layer
                    for key in ["host", "repository", "projectId"] { entry[key] = item.reference[key] }
                    entry["provider"] = detail["provider"]
                    if entry["title"].string == nil { entry["title"] = layer["headBranch"] }
                    guard let other = ReviewItem(entry, kind: .pullRequest) else { return nil }
                    let current = other.reference == item.reference
                    return Row(title: "\(other.key) · \(other.title)", detail: other.state,
                               symbol: current ? "arrow.right" : "arrow.triangle.branch", action: current ? nil : .layer(other))
                }
                sections.append((String(localized: "Stack"), rows))
            }
            let checks = (detail["checks"].array ?? []).map { check in
                let status = check["status"].string ?? ""
                let symbol = switch status {
                case "success": "checkmark.circle"
                case "failure", "action-required": "exclamationmark.circle"
                case "pending": "clock"
                default: "minus.circle"
                }
                return Row(title: check["name"].string ?? "", detail: status.capitalized, symbol: symbol,
                           action: ReviewItem.webURL(check["url"]).map(Action.open))
            }
            if !checks.isEmpty {
                let passed = (detail["checks"].array ?? []).filter { $0["status"].string == "success" }.count
                let summary = Row(title: String(localized: "Checks"), detail: String(localized: "\(passed) of \(checks.count) passed"),
                                  symbol: showsChecks ? "chevron.down" : "chevron.right", action: .checks)
                sections.append((nil, showsChecks ? [summary] + checks : [summary]))
            }
        } else {
            let linked = (detail["linkedPullRequests"].array ?? []).map {
                Row(title: $0["title"].string ?? "", detail: $0["repository"].string,
                    symbol: "arrow.triangle.branch", action: ReviewItem.webURL($0["url"]).map(Action.open))
            }
            if !linked.isEmpty { sections.append((String(localized: "Pull requests"), linked)) }
        }

        var conversation: [Row] = []
        if canComment {
            if !isPR && detail["commentAudiences"].bool == true {
                conversation.append(replyRow(.note))
                conversation.append(replyRow(.publicReply))
            } else {
                conversation.append(replyRow(.comment))
            }
        }
        if source["commentsCursor"].string != nil {
            conversation.append(Row(title: String(localized: "Load earlier comments"), action: .older(nil)))
        }
        let threads = (activity["reviewThreads"].array ?? []) + (activity["overviewThreads"].array ?? [])
        if isPR {
            let replies = Set(threads.flatMap { ($0["comments"].array ?? []).compactMap { $0["id"].string } })
            conversation += (source["comments"].array ?? []).compactMap { comment in
                if let id = comment["id"].string, replies.contains(id) { return nil }
                return commentRow(comment)
            }
        } else {
            var entries = (source["comments"].array ?? []).map { ($0["createdAt"].string ?? "", commentRow($0)) }
            for event in source["events"].array ?? [] {
                let text = [event["actor"]["login"].string, event["kind"].string?.replacingOccurrences(of: "-", with: " "),
                            event["detail"].string].compactMap { $0 }.joined(separator: " ")
                let url = ReviewItem.webURL(event["reference"]["url"])
                entries.append((event["createdAt"].string ?? "", Row(title: text, action: url.map(Action.open))))
            }
            conversation += entries.sorted { $0.0 < $1.0 }.map(\.1)
        }
        if source["commentsTruncated"].bool == true || source["reviewThreadsTruncated"].bool == true {
            conversation.append(Row(title: String(localized: "Open in browser for the full discussion"), action: item.url.map(Action.open)))
        }
        if source["commentsUnavailable"].bool == true {
            conversation.append(Row(title: String(localized: "Comments unavailable"), action: .retry))
        }
        if !conversation.isEmpty { sections.append((String(localized: "Discussion"), conversation)) }

        for thread in threads {
            var heading = thread["path"].string ?? String(localized: "Discussion")
            if let line = thread["line"].int { heading += ":\(line)" }
            if thread["isOutdated"].bool == true { heading += String(localized: " · Outdated") }
            if thread["isResolved"].bool == true { heading += String(localized: " · Resolved") }
            var rows: [Row] = []
            if let path = thread["path"].string, detail["capabilities"]["diff"].bool == true,
               thread["isOutdated"].bool != true {
                let location = ReviewLocation(path: path, old: thread["side"] == "left", line: thread["line"].int)
                rows.append(Row(title: String(localized: "Show in diff"), symbol: "doc.text", action: .file(location)))
            }
            rows += (thread["comments"].array ?? []).map { comment in
                var value = comment
                value["kind"] = "review-comment"
                return commentRow(value)
            }
            if thread["nextCommentsCursor"].string != nil {
                rows.append(Row(title: String(localized: "More replies"), action: .older(thread)))
            }
            if writable, detail["capabilities"]["review"]["reply"].bool == true,
               detail["viewerPermissions"]["comment"].bool == true, let id = thread["id"].string {
                rows.append(replyRow(.thread(id)))
            }
            if let resolution = access.resolution(item: item, thread: thread) {
                rows.append(Row(title: resolution.title, action: .mutation(resolution)))
            }
            sections.append((heading, rows))
        }
        let commits = (activity["commits"].array ?? []).compactMap { commit -> Row? in
            guard let sha = commit["oid"].string else { return nil }
            return Row(title: commit["messageHeadline"].string ?? "", readingID: "commit:" + sha, detail: String(sha.prefix(8)),
                       action: detail["capabilities"]["diff"].bool == true ? .diff(sha) : nil)
        }
        if !commits.isEmpty { sections.append((String(localized: "Commits"), commits)) }
        if let failure {
            sections.append((nil, [Row(title: String(localized: "Try again"), detail: failure, action: .retry)]))
        } else if loading && activity == .null {
            sections.append((nil, [Row(title: String(localized: "Loading…"))]))
        }
        tableView.reloadData()
        if let (id, y) = anchor {
            for (section, block) in sections.enumerated() {
                if let row = block.rows.firstIndex(where: { $0.readingID == id }) {
                    tableView.restoreReadingRow(IndexPath(row: row, section: section), at: y)
                    break
                }
            }
        }
    }

    private func replyRow(_ reply: ReviewReply) -> Row {
        Row(title: reply.title, symbol: "bubble.left", action: .compose(reply))
    }

    private func commentRow(_ comment: JSON) -> Row {
        var labels = [comment["author"]["login"].string ?? String(localized: "Unknown author")]
        if comment["internal"].bool == true { labels.append(String(localized: "Internal note")) }
        if let state = comment["reviewState"].string { labels.append(state.capitalized) }
        if let date = comment["createdAt"].string { labels.append(String(date.prefix(10))) }
        return Row(title: labels.joined(separator: " · "), readingID: comment["id"].string.map { "comment:" + $0 },
                   markdown: comment["body"].string ?? "",
                   reactions: ReviewReactions(item: item, access: access, source: comment, isComment: true),
                   editableComment: item.kind == .pullRequest && access.canEditComment(comment) ? comment : nil)
    }

    private func loadOlder(_ thread: JSON?) {
        guard !loading else { return }
        var payload = item.reference
        if let thread {
            payload["threadId"] = thread["id"]
            payload["cursor"] = thread["nextCommentsCursor"]
        } else {
            payload["cursor"] = detail["commentsCursor"]
        }
        loading = true
        task = Task { [weak self, rpc] in
            do {
                let page = try await rpc.call(thread == nil ? "issues.comments" : "pullRequests.threadComments", payload)
                guard let self, !Task.isCancelled else { return }
                if let thread {
                    let key = thread["path"].string == nil ? "overviewThreads" : "reviewThreads"
                    activity[key] = .array((activity[key].array ?? []).map { current in
                        guard current["id"] == thread["id"] else { return current }
                        var next = current
                        Self.appendReplies(page, to: &next)
                        return next
                    })
                    if let id = thread["id"].string { expandedReplies[id, default: 0] += 1 }
                } else {
                    let additional = page["comments"].array ?? []
                    detail["comments"] = .array(additional + (detail["comments"].array ?? []))
                    detail["commentsCursor"] = page["nextCursor"]
                }
                failure = nil
            } catch {
                guard !Task.isCancelled else { return }
                self?.failure = error.localizedDescription
            }
            self?.loading = false
            self?.render()
            self?.refreshIfNeeded()
        }
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections[section].title
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections[section].rows.count
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let row = sections[indexPath.section].rows[indexPath.row]
        if let markdown = row.markdown {
            let cell = tableView.dequeueReusableCell(withIdentifier: "body", for: indexPath) as! ReviewBodyCell
            cell.display(title: row.title, markdown: markdown, width: tableView.bounds.width)
            let reactions = row.reactions.map { savedReactions[$0.subjectID] ?? $0 }
            cell.displayReactions(reactions, enabled: !loading && !writing) { [weak self] content in
                if let reactions { self?.react(content, to: reactions) }
            }
            cell.onEdit = row.editableComment.map { comment in
                { [weak self] in self?.editComment(comment) }
            }
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        var config = UIListContentConfiguration.subtitleCell()
        config.text = row.title
        config.textProperties.numberOfLines = 0
        if indexPath == IndexPath(row: 0, section: 0) { config.textProperties.font = .preferredFont(forTextStyle: .title3) }
        config.secondaryText = row.detail
        config.secondaryTextProperties.numberOfLines = 0
        config.secondaryTextProperties.color = .secondaryLabel
        config.image = row.symbol.flatMap { UIImage(systemName: $0) }
        config.textToSecondaryTextVerticalPadding = 4
        cell.contentConfiguration = config
        cell.backgroundColor = .black
        switch row.action {
        case .diff, .compose, .chat, .thread, .returnToDraft, .guide, .file, .layer: cell.accessoryType = .disclosureIndicator
        default: cell.accessoryType = .none
        }
        cell.selectionStyle = row.action == nil ? .none : .default
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch sections[indexPath.section].rows[indexPath.row].action {
        case .open(let url): UIApplication.shared.open(url)
        case .chat: startChat(item.prompt)
        case .thread(let id): openThread(id)
        case .link(let id, let link): setLink(id, link: link)
        case .watch(let watch): toggleWatch(watch)
        case .retryThreads: loadThreads()
        case .returnToDraft: returnToDraft()
        case .diff(let commit): showChanges(commit: commit)
        case .guide: showGuide()
        case .file(let location): showFile(location, head: access.head, files: files)
        case .layer(let other):
            let page = ReviewDetailViewController(rpc: rpc, environment: environment, item: other, following: updates)
            page.onChange = { [weak self] in
                self?.didWrite()
            }
            navigationController?.pushViewController(page, animated: true)
        case .actions: showActions(at: indexPath)
        case .mutation(let mutation): confirm(mutation)
        case .draft(let draft): showDraft(draft, at: indexPath)
        case .review:
            let menu = UIAlertController(title: String(localized: "Review"), message: nil, preferredStyle: .actionSheet)
            for verdict in access.verdicts {
                let title = switch verdict {
                case "approve": String(localized: "Approve")
                case "request-changes": String(localized: "Request changes")
                default: String(localized: "Comment")
                }
                menu.addAction(UIAlertAction(title: title, style: .default) { [weak self] _ in
                    self?.submitReview(verdict, action: title)
                })
            }
            showMenu(menu, at: indexPath)
        case .compose(let reply):
            let editor = ReviewReplyViewController(title: reply.title, context: "\(item.key) · \(item.title)",
                                                    action: String(localized: "Post")) { [rpc, item] _, body in
                let (method, payload) = reply.request(for: item, body: body)
                _ = try await rpc.call(method, payload)
            }
            editor.onSaved = { [weak self] in self?.didWrite() }
            presentWorkspaceSheet(editor)
        case .older(let thread): loadOlder(thread)
        case .checks:
            showsChecks.toggle()
            render()
        case .retry: load(refresh: true)
        case nil: break
        }
    }
}

private extension ReviewDetailViewController {
    var sourceChat: ChatController? {
        guard let owner, owner === workspace else { return nil }
        return (navigationController as? ThreadTools)?.source ?? owner.chat
    }

    // A combined list can be beside a chat from a different machine.
    var owner: WorkspaceController? { enclosingWorkspace }

    var workspace: WorkspaceController? {
        guard let owner else { return nil }
        let target = owner.environment.id == environment.id ? owner : owner.sessions?.machine(environment.id)
        return target?.rpc === rpc ? target : nil
    }

    func leaveReview(for target: WorkspaceController, then action: @escaping () -> Void) {
        guard let owner, workspace === target else { return }
        owner.leaveTool(navigationController) {
            if owner === target { action() }
            else { owner.sessions?.select(target.environment.id) { if $0 === target { action() } } }
        }
    }

    var checkout: JSON? {
        item.draftCheckout(branch: detail["headBranch"].string, permissions: environment.permissions)
    }

    var canStart: Bool {
        guard let workspace, workspace.canWrite, workspace.connected, !workspace.showingCache else { return false }
        return item.kind == .issue || checkout != nil
    }

    var currentDraft: ChatController? {
        guard let chat = sourceChat, chat.threadID == nil, item.matches(chat.reviewOrigin) else { return nil }
        return chat
    }

    func loadThreads() {
        linksTask?.cancel()
        guard environment.permissions.contains("orchestration:read"), let workspace,
              item.kind == .pullRequest || workspace.catalog?.supportsIssueLinkedThreads == true else { return }
        linksTask = Task { [weak self, rpc, item, data = workspace.data] in
            do {
                let result = try await rpc.call(item.kind.rawValue + ".linkedThreads", item.linkedThreadsInput)
                guard !Task.isCancelled else { return }
                let links = (result["threads"].array ?? []).compactMap(ReviewThread.init)
                self?.linkedThreads = links
                self?.linksFailure = nil
                self?.render()
                guard !links.isEmpty, item.kind == .pullRequest, self?.workspace?.canWrite == true,
                      self?.workspace?.catalog?.supportsThreadPullRequestWatch == true else { return }
                // linkedThreads carries titles. The shared shell carries the live watch on each link.
                let ids = Set(links.map(\.id))
                for try await shell in await data.shell() {
                    guard let self, !Task.isCancelled else { return }
                    var updated: [String: ReviewWatch] = [:]
                    for thread in shell.threads where ids.contains(thread.id) {
                        updated[thread.id] = ReviewWatch(thread.raw, item: item)
                    }
                    guard updated != watches else { continue }
                    watches = updated
                    render()
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                linksFailure = error.localizedDescription
                render()
            }
        }
    }

    var visibleLinks: [ReviewThread] {
        guard let workspace, let linkedThreads, !linkedThreads.isEmpty,
              workspace.sidebar.hasTagSettings || workspace.sidebar.tagSettingsUnavailable else { return [] }
        guard workspace.sidebar.tagVisibility.isFiltering else { return linkedThreads }
        // A link alone has no lineage. Only a loaded shell row can prove its parent is visible.
        let shell = workspace.snapshot
        let ids = Set(linkedThreads.map(\.id))
        let rows = shell.threads.filter { ids.contains($0.id) }
        let visible = Set(workspace.sidebar.visibleThreads(rows).map(\.id))
        return linkedThreads.filter { visible.contains($0.id) }
    }

    func addConversations() {
        guard let workspace else { return }
        var rows: [Row] = []
        let links = visibleLinks
        for link in links {
            let status = link.archived ? String(localized: "Archived thread") :
                (link.settled ? String(localized: "Settled thread") : nil)
            rows.append(Row(title: link.title, detail: status, symbol: "bubble.left", action: .thread(link.id)))
            if let watch = watches[link.id], canChangeWatch(watch) {
                let title = watch.watching ? String(localized: "Stop watching") : String(localized: "Watch for changes")
                let target = [environment.name, workspace.project(watch.projectID)?.title, links.count > 1 ? link.title : nil]
                    .compactMap { $0 }.joined(separator: " · ")
                rows.append(Row(title: title, detail: target, symbol: watch.watching ? "eye.slash" : "eye", action: .watch(watch)))
            }
        }
        if let linksFailure {
            rows.append(Row(title: String(localized: "Retry linked threads"), detail: linksFailure,
                            symbol: "arrow.clockwise", action: .retryThreads))
        }
        if let currentDraft {
            rows.append(Row(title: String(localized: "Return to draft"), detail: currentDraft.project.title,
                            symbol: "square.and.pencil", action: .returnToDraft))
        } else if canStart {
            let project = item.reference["projectId"].string.flatMap(workspace.project)
            let target = [project?.title, checkout?["branch"].string].compactMap { $0 }.joined(separator: " · ")
            rows.append(Row(title: String(localized: "Start a thread"), detail: target, symbol: "square.and.pencil", action: .chat))
        }
        if workspace.canWrite, workspace.connected, !workspace.showingCache, let thread = sourceChat?.thread,
           thread.archivedAt == nil, item.url != nil, let linkedThreads, linksFailure == nil {
            let linked = linkedThreads.contains { $0.id == thread.id }
            rows.append(Row(title: linked ? String(localized: "Unlink current thread") : String(localized: "Link current thread"),
                            detail: thread.title, symbol: linked ? "minus.circle" : "link",
                            action: .link(thread.id, !linked)))
        }
        if !rows.isEmpty { sections.append((String(localized: "Threads"), rows)) }
    }

    func canChangeWatch(_ watch: ReviewWatch) -> Bool {
        guard linksFailure == nil, let workspace, workspace.canOperate, workspace.catalogReady,
              workspace.catalog?.supportsThreadPullRequestWatch == true else { return false }
        return watch.watching || detail["state"] == "open"
    }

    func toggleWatch(_ watch: ReviewWatch) {
        guard !writing else { return }
        writing = true
        Task {
            defer { writing = false }
            do {
                let family = try await rpc.call("orchestration.getThreadFamily", ["threadId": .string(watch.threadID)])
                guard viewIfLoaded?.window != nil, navigationController?.topViewController === self else { return }
                guard canChangeWatch(watch), watches[watch.threadID] == watch, visibleLinks.contains(where: { $0.id == watch.threadID }),
                      let row = family["threads"].array?.first(where: { $0["id"].string == watch.threadID }),
                      ReviewWatch(row, item: item) == watch else {
                    loadThreads()
                    throw RPCError(String(localized: "This watch changed. Check the linked thread and try again."))
                }
                _ = try await rpc.call("orchestration.dispatchCommand", watch.command)
            } catch { reportFailure(error) }
        }
    }

    func setLink(_ id: String, link: Bool) {
        guard !writing, let workspace, workspace.canWrite, sourceChat?.threadID == id,
              let command = item.linkCommand(threadID: id, link: link) else { return }
        writing = true
        Task {
            defer { writing = false }
            do {
                _ = try await rpc.call("orchestration.dispatchCommand", command)
                if !link, sourceChat?.threadID == id, item.matches(sourceChat?.reviewOrigin) {
                    sourceChat?.reviewOrigin = nil
                }
                loadThreads()
            } catch { reportFailure(error) }
        }
    }

    func returnToDraft(quote: String? = nil) {
        guard let workspace, let chat = currentDraft else { return }
        workspace.leaveTool(navigationController) {
            guard workspace.openChats.contains(chat), chat.canCompose, chat.threadID == nil else { return }
            do {
                if let quote { try chat.appendReviewContext(quote) }
                chat.composer.focus()
            } catch { chat.reportFailure(error) }
        }
    }

    func startChat(_ prompt: String) {
        guard canStart, let workspace else { return }
        let projects = workspace.projects.filter { $0.raw["archivedAt"] == .null }
        let start: (Project) -> Void = { [weak self, weak workspace, item, checkout] project in
            guard let workspace else { return }
            self?.leaveReview(for: workspace) {
                workspace.openReviewDraft(project: project, prompt: prompt, checkout: checkout, origin: item)
            }
        }
        if item.kind == .issue, projects.count > 1 {
            let picker = SidebarProjects(projects: projects, mode: .review, selectedID: item.reference["projectId"].string)
            picker.onPick = { project in if let project { start(project) } }
            presentWorkspaceSheet(picker)
        } else if let project = projects.first(where: { $0.id == item.reference["projectId"].string }) {
            start(project)
        } else { reportFailure(WorkspaceError.unavailable) }
    }

    func openThread(_ id: String, prompt: String? = nil) {
        guard let workspace, visibleLinks.contains(where: { $0.id == id }) else { return }
        openingThread?.cancel()
        openingThread = Task { [weak self, weak workspace, weak page = navigationController?.topViewController, data = workspace.data] in
            do {
                let thread = try await data.lookupThread(id)
                guard !Task.isCancelled, let self, let workspace, let page, page.viewIfLoaded?.window != nil,
                      navigationController?.topViewController === page, visibleLinks.contains(where: { $0.id == id }) else { return }
                guard workspace.project(thread.projectId) != nil else { throw WorkspaceError.unavailable }
                leaveReview(for: workspace) { [item] in
                    guard let chat = workspace.open(thread, linked: true) else { return }
                    chat.reviewOrigin = item
                    guard let prompt else { return }
                    guard chat.canCompose, thread.archivedAt == nil else { chat.reportFailure(WorkspaceError.readOnly); return }
                    chat.loadViewIfNeeded()
                    do { try chat.appendReviewContext(prompt) }
                    catch { chat.reportFailure(error) }
                }
            } catch { self?.reportFailure(error) }
        }
    }

    var quoteAction: ((String) -> Void)? {
        guard workspace?.canWrite == true, currentDraft != nil || canStart || visibleLinks.contains(where: { !$0.archived }) else { return nil }
        return { [weak self] quote in
            guard let self, let page = navigationController?.topViewController else { return }
            // Tapping a line can call back while the diff's comment alert is closing.
            if let transition = page.presentedViewController?.transitionCoordinator,
               transition.animate(alongsideTransition: nil, completion: { _ in self.addQuote(quote, from: page) }) { return }
            addQuote(quote, from: page)
        }
    }

    func addQuote(_ quote: String, from page: UIViewController) {
        guard navigationController?.topViewController === page else { return }
        if currentDraft != nil { returnToDraft(quote: quote); return }
        let prompt = item.prompt + "\n\n" + quote
        let links = visibleLinks.filter { !$0.archived }
        guard !links.isEmpty else { startChat(prompt); return }
        let menu = UIAlertController(title: String(localized: "Add to thread"), message: nil, preferredStyle: .actionSheet)
        for link in links {
            menu.addAction(UIAlertAction(title: link.title, style: .default) { [weak self] _ in
                self?.openThread(link.id, prompt: prompt)
            })
        }
        if canStart {
            menu.addAction(UIAlertAction(title: String(localized: "Start a thread"), style: .default) { [weak self] _ in
                self?.startChat(prompt)
            })
        }
        menu.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        menu.popoverPresentationController?.sourceView = page.view
        menu.popoverPresentationController?.sourceRect = CGRect(x: page.view.bounds.midX, y: page.view.bounds.midY, width: 1, height: 1)
        page.present(menu, animated: true)
    }
}

private extension ReviewDetailViewController {
    func react(_ content: String, to reactions: ReviewReactions) {
        var updated = reactions
        guard !writing, !loading, let request = updated.toggle(content, item: item) else { return }
        writing = true
        refreshControl?.isEnabled = false
        tableView.reconfigureRows(at: tableView.indexPathsForVisibleRows ?? [])
        Task {
            defer {
                writing = false
                refreshControl?.isEnabled = true
                tableView.reconfigureRows(at: tableView.indexPathsForVisibleRows ?? [])
            }
            do {
                _ = try await rpc.call(request.method, request.payload)
                savedReactions[updated.subjectID] = updated
            } catch {
                let alert = UIAlertController(title: String(localized: "Couldn’t save reaction"),
                                              message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                present(alert, animated: true)
            }
        }
    }

    func didWrite() {
        onChange?()
        if item.kind == .pullRequest { loadThreads() }
        load(refresh: item.kind == .issue)
    }

    func showMenu(_ menu: UIAlertController, at indexPath: IndexPath) {
        menu.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        menu.popoverPresentationController?.sourceView = tableView
        menu.popoverPresentationController?.sourceRect = tableView.rectForRow(at: indexPath)
        present(menu, animated: true)
    }

    func showActions(at indexPath: IndexPath) {
        let menu = UIAlertController(title: item.key, message: nil, preferredStyle: .actionSheet)
        if access.canEdit {
            menu.addAction(UIAlertAction(title: String(localized: "Edit title and description"), style: .default) { [weak self] _ in
                self?.edit()
            })
        }
        for field in editableFields {
            menu.addAction(UIAlertAction(title: field.title, style: .default) { [weak self] _ in
                guard let self else { return }
                let picker = ReviewPicker(rpc: rpc, item: item, detail: detail, field: field)
                picker.onChange = { [weak self] in self?.didWrite() }
                presentWorkspaceSheet(picker)
            })
        }
        for mutation in access.mutations(item: item, stack: stack) {
            menu.addAction(UIAlertAction(title: mutation.title, style: mutation.destructive ? .destructive : .default) { [weak self] _ in
                self?.confirm(mutation)
            })
        }
        showMenu(menu, at: indexPath)
    }

    func confirm(_ mutation: ReviewMutation) {
        guard !writing else { return }
        let message = [location, "\(item.key) · \(detail["title"].string ?? item.title)", mutation.explanation]
            .compactMap { $0 }.joined(separator: "\n\n")
        let alert = paneAlert(title: mutation.title, message: message)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: mutation.title, style: mutation.destructive ? .destructive : .default) { [weak self] _ in
            guard let self, !writing else { return }
            writing = true
            Task {
                defer { self.writing = false }
                do {
                    _ = try await self.rpc.call(mutation.method, mutation.payload)
                    self.didWrite()
                } catch {
                    self.load(refresh: true)
                    let failure = self.paneAlert(title: mutation.title, message: error.localizedDescription)
                    failure.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                    self.present(failure, animated: true)
                }
            }
        })
        present(alert, animated: true)
    }

    func edit() {
        let oldTitle = detail["title"].string ?? item.title
        let oldBody = detail["body"].string ?? ""
        let editor = ReviewReplyViewController(title: String(localized: "Edit"), context: item.key,
                                               action: String(localized: "Save"), subject: oldTitle, body: oldBody,
                                               requiresBody: false) { [rpc, item] title, body in
            guard title != oldTitle || body != oldBody else { return }
            var payload = item.reference
            if title != oldTitle { payload["title"] = .string(title) }
            if body != oldBody { payload["body"] = .string(body) }
            _ = try await rpc.call(item.kind.rawValue + ".update", payload)
        }
        editor.onSaved = { [weak self] in self?.didWrite() }
        presentWorkspaceSheet(editor)
    }

    func editComment(_ comment: JSON) {
        guard access.canEditComment(comment) else { return }
        let oldBody = comment["body"].string ?? ""
        let editor = ReviewReplyViewController(title: String(localized: "Edit comment"), context: item.key,
                                               action: String(localized: "Save"), body: oldBody) { [rpc, item] _, body in
            guard body != oldBody else { return }
            var payload = item.reference
            payload["commentId"] = comment["id"]
            payload["kind"] = comment["kind"]
            payload["body"] = .string(body)
            _ = try await rpc.call("pullRequests.updateComment", payload)
        }
        editor.onSaved = { [weak self] in self?.didWrite() }
        presentWorkspaceSheet(editor)
    }

    func showGuide() {
        guard guidesEnabled else { return }
        let page = ReviewGuideViewController(rpc: rpc, item: item, environmentID: environment.id,
                                             canGenerate: environment.permissions.contains("orchestration:operate"),
                                             reviewHead: access.verdicts.isEmpty ? nil : access.head)
        if detail["capabilities"]["diff"].bool == true {
            page.onFile = { [weak self] location, head, files in self?.showFile(location, head: head, files: files) }
        }
        page.onFinish = { [weak self] head in
            guard let self else { return }
            if let head, head == access.head, !access.verdicts.isEmpty {
                returnToReview()
            } else {
                navigationController?.popToViewController(self, animated: true)
                if head != access.head { load(refresh: true) }
            }
        }
        navigationController?.pushViewController(page, animated: true)
    }

    func showFile(_ location: ReviewLocation, head: String?, files: ReviewFileLookup) {
        let diff = GitDiffViewController(title: location.label) { [files] in try await files.file(location.path) }
        diff.initialRow = location.row(in:)
        diff.onQuote = quoteAction
        if head == access.head { diff.comments = comments() }
        if let url = item.url {
            let open = UIBarButtonItem(image: UIImage(systemName: "safari"), primaryAction: UIAction { _ in
                UIApplication.shared.open(url)
            })
            open.accessibilityLabel = String(localized: "Open in browser")
            diff.navigationItem.leftItemsSupplementBackButton = true
            diff.navigationItem.leftBarButtonItems = (diff.navigationItem.leftBarButtonItems ?? []) + [open]
        }
        navigationController?.pushViewController(diff, animated: true)
    }

    func comments(replacing: ReviewLineDraft? = nil) -> ReviewDiffComments? {
        guard access.canAnnotate, let head = access.head else { return nil }
        return ReviewDiffComments(head: head, ranges: access.canSelectLines, replacing: replacing) { [weak self] presenter, draft in
            self?.editDraft(draft, from: presenter, moving: replacing != nil)
        }
    }

    func showChanges(commit: String? = nil, replacing: ReviewLineDraft? = nil) {
        let changes = ReviewChangesViewController(environmentID: environment.id, rpc: rpc, item: item,
                                                  commit: commit, access: access)
        changes.onQuote = quoteAction
        if commit == nil, let comments = comments(replacing: replacing) {
            changes.onReview = { [weak self] in self?.returnToReview() }
            changes.comments = comments
        }
        navigationController?.pushViewController(changes, animated: true)
    }

    func returnToReview() {
        navigationController?.popToViewController(self, animated: true)
        render()
        if let reviewSection {
            tableView.scrollToRow(at: IndexPath(row: 0, section: reviewSection), at: .top, animated: false)
        }
    }

    func editDraft(_ draft: ReviewLineDraft, from presenter: UIViewController, moving: Bool = false) {
        let editor = ReviewReplyViewController(
            title: String(localized: "Review comment"), context: draft.location + "\n" + draft.code,
            action: String(localized: "Save draft"), body: draft.body
        ) { [drafts] _, body in
            var updated = draft
            updated.body = body
            drafts.current.save(updated)
        }
        editor.onSaved = { [weak self] in
            if moving { self?.returnToReview() } else { self?.render() }
            UIAccessibility.post(notification: .announcement, argument: String(localized: "Draft saved"))
        }
        presenter.presentWorkspaceSheet(editor)
    }

    func showDraft(_ draft: ReviewLineDraft, at indexPath: IndexPath) {
        let menu = UIAlertController(title: draft.location, message: draft.code, preferredStyle: .actionSheet)
        if draft.head == access.head, detail["capabilities"]["diff"].bool == true {
            menu.addAction(UIAlertAction(title: String(localized: "Show in diff"), style: .default) { [weak self] _ in
                guard let self else { return }
                showFile(draft.anchor, head: draft.head, files: files)
            })
        }
        menu.addAction(UIAlertAction(title: String(localized: "Edit draft"), style: .default) { [weak self] _ in
            guard let self else { return }
            editDraft(draft, from: self)
        })
        if access.canAnnotate {
            menu.addAction(UIAlertAction(title: String(localized: "Move to another line"), style: .default) { [weak self] _ in
                self?.showChanges(replacing: draft)
            })
        }
        menu.addAction(UIAlertAction(title: String(localized: "Delete draft"), style: .destructive) { [weak self] _ in
            let confirm = UIAlertController(title: String(localized: "Delete draft?"), message: draft.body, preferredStyle: .alert)
            confirm.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            confirm.addAction(UIAlertAction(title: String(localized: "Delete"), style: .destructive) { [weak self] _ in
                self?.drafts.current.comments.removeAll { $0.id == draft.id }
                self?.render()
            })
            self?.present(confirm, animated: true)
        })
        showMenu(menu, at: indexPath)
    }

    func submitReview(_ verdict: String, action: String) {
        let pending = drafts.current
        let count = pending.comments.count
        let context = String(localized: "\(item.key) · \(item.title)\nThis review includes \(count) inline comments.")
        let editor = ReviewReplyViewController(
            title: action, context: context, action: String(localized: "Submit"), body: pending.summary,
            requiresBody: access.needsSummary(verdict: verdict, hasComments: count > 0)
        ) { [rpc, item, access, drafts] _, body in
            var sent = pending
            sent.summary = body
            guard let payload = sent.submission(item: item, access: access, verdict: verdict) else {
                throw NSError(domain: "Review", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: String(localized: "Refresh the pull request and check your draft comments.")
                ])
            }
            _ = try await rpc.call("pullRequests.submitReview", payload)
            drafts.current.clearSubmitted(sent)
        }
        editor.onBodyChanged = { [drafts] body in drafts.summary = body }
        editor.onSaved = { [weak self] in self?.didWrite() }
        presentWorkspaceSheet(editor)
    }
}
