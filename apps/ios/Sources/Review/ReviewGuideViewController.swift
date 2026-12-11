import UIKit

struct ReviewGuide: Equatable {
    let result: JSON
    init(_ result: JSON) { self.result = result }

    var head: String? { result["guide"]["headSha"].string }
    var currentHead: String? { result["currentHeadSha"].string }
    var current: Bool { head != nil && head == currentHead }
    var stops: [JSON] { result["guide"]["stops"].array ?? [] }
    var running: Bool { result["run"]["_tag"] == "Running" }
    var failure: String? {
        let run = result["run"]
        guard run["_tag"] == "Failed", let currentHead, run["headSha"].string == currentHead else { return nil }
        return run["detail"].string
    }

    func excerpts(at index: Int) -> [(location: ReviewLocation, caption: String)] {
        guard current, stops.indices.contains(index) else { return [] }
        return (stops[index]["excerpts"].array ?? []).compactMap { excerpt in
            guard let path = excerpt["path"].string, let line = excerpt["start"].int,
                  let end = excerpt["end"].int, line > 0, end >= line else { return nil }
            return (ReviewLocation(path: path, old: excerpt["side"] == "old", line: line, end: end),
                    excerpt["caption"].string ?? "")
        }
    }
}

final class ReviewGuideViewController: UITableViewController {
    var onFile: ((ReviewLocation, String?, ReviewFileLookup) -> Void)?
    var onFinish: ((String?) -> Void)?
    private let rpc: RPCClient
    private let item: ReviewItem
    private let environmentID: String
    private lazy var files = ReviewFileLookup(environmentID: environmentID, reference: item.reference)
    private let canGenerate: Bool
    private let reviewHead: String?

    private enum Action {
        case refresh, generate, stop(Int), file(ReviewLocation), retryFiles, finish
    }

    private struct Row {
        let title: String
        var detail: String?
        var symbol: String?
        var markdown = false
        var code = false
        var action: Action?
    }

    private var guide: ReviewGuide?
    private var selected: Int?
    private var rows: [Row] = []
    private var previews: [ReviewLocation: String] = [:]
    private var failure: String?
    private var fileError: String?
    private var connected = false
    private var generating = false
    private var request: Task<Void, Never>?
    private var poll: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var excerpts: Task<Void, Never>?

    init(rpc: RPCClient, item: ReviewItem, environmentID: String, canGenerate: Bool, reviewHead: String?) {
        self.rpc = rpc
        self.item = item
        self.environmentID = environmentID
        self.canGenerate = canGenerate
        self.reviewHead = reviewHead
        super.init(style: .plain)
        title = String(localized: "Review guide")
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        request?.cancel()
        poll?.cancel()
        connection?.cancel()
        excerpts?.cancel()
    }

    private var codeFont: UIFont?

    @objc private func refreshCodeFont() {
        codeFont = ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 13, style: .footnote)
        tableView.reconfigureRows(at: (tableView.indexPathsForVisibleRows ?? []).filter { rows[$0.row].code })
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        refreshCodeFont()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.refreshCodeFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(refreshCodeFont), name: ReadingSizes.didChange, object: nil)
        tableView.backgroundColor = .appBackground
        tableView.selfSizingInvalidation = .enabledIncludingConstraints
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        tableView.register(ReviewBodyCell.self, forCellReuseIdentifier: "body")
        navigationItem.largeTitleDisplayMode = .never
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.load() }, for: .valueChanged)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if excerpts?.isCancelled == true { loadExcerpts() }
        connection?.cancel()
        connection = Task { [weak self, rpc] in
            for await status in await rpc.statusUpdates() {
                guard !Task.isCancelled, let self else { return }
                connected = status == .connected
                render()
                if connected { load() } else { poll?.cancel() }
            }
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        connection?.cancel()
        connection = nil
        poll?.cancel()
        excerpts?.cancel()
    }

    private func load(generate: Bool = false) {
        guard request == nil else { return }
        if generate {
            guard connected, canGenerate, let guide, !guide.running else { return }
        }
        poll?.cancel()
        generating = generate
        let hadFailure = failure != nil
        failure = nil
        if generate || hadFailure { render() }
        request = Task { [weak self, rpc, item] in
            var changed = false
            do {
                let value = try await rpc.call(generate ? "pullRequests.generateReviewGuide" : "pullRequests.reviewGuide", item.reference)
                guard let self, !Task.isCancelled else { return }
                let next = ReviewGuide(value)
                changed = next != guide
                let rewritten = next.head != guide?.head ||
                    next.result["guide"]["generatedAt"] != guide?.result["guide"]["generatedAt"]
                let changedHead = next.currentHead != guide?.currentHead
                if guide != nil && changedHead { files = ReviewFileLookup(environmentID: environmentID, reference: item.reference) }
                guide = next
                if rewritten { selected = nil }
                if rewritten || changedHead { loadExcerpts() }
            } catch {
                guard !Task.isCancelled else { return }
                self?.failure = error.localizedDescription
            }
            guard let self else { return }
            request = nil
            generating = false
            refreshControl?.endRefreshing()
            if changed || generate || failure != nil { render() }
            if guide?.running == true, failure == nil, connection != nil, connected {
                poll = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(5)) } catch { return }
                    self?.load()
                }
            }
        }
    }

    private func loadExcerpts() {
        excerpts?.cancel()
        excerpts = nil
        fileError = nil
        previews.removeAll()
        guard onFile != nil, let selected, let locations = guide?.excerpts(at: selected).map(\.location),
              !locations.isEmpty else { return }
        excerpts = Task { [weak self, files] in
            do {
                let result = try await files.previews(locations)
                guard !Task.isCancelled else { return }
                self?.previews = result
            } catch {
                guard !Task.isCancelled else { return }
                self?.fileError = error.localizedDescription
            }
            self?.excerpts = nil
            self?.render()
        }
    }

    private func render() {
        rows = []
        navigationItem.rightBarButtonItem = nil
        if let failure {
            rows.append(Row(title: String(localized: "Try again"), detail: failure, symbol: "arrow.clockwise", action: .refresh))
        } else if generating || guide?.running == true {
            rows.append(Row(title: String(localized: "Writing guide…"),
                            detail: String(localized: "You can leave and come back when it’s ready."), symbol: "clock"))
        } else if let error = guide?.failure {
            rows.append(Row(title: String(localized: "Couldn’t write the guide"), detail: error))
        } else if guide == nil {
            rows.append(Row(title: connected ? String(localized: "Loading guide…") : String(localized: "Connecting…")))
        }
        if let guide {
            if guide.head != nil && !guide.current {
                rows.append(Row(title: String(localized: "Outdated guide"),
                                detail: String(localized: "Code excerpts are hidden until the guide matches the current revision."),
                                symbol: "exclamationmark.triangle"))
            }
            if guide.head == nil && !generating && !guide.running && guide.failure == nil {
                rows.append(Row(title: String(localized: "No review guide yet")))
            }
            if connected && canGenerate && !generating && !guide.running && failure == nil {
                if guide.head == nil {
                    rows.append(Row(title: String(localized: "Write guide"), symbol: "pencil", action: .generate))
                } else {
                    let rewrite = UIAction(title: String(localized: "Rewrite guide"), image: UIImage(systemName: "arrow.clockwise")) {
                        [weak self] _ in self?.load(generate: true)
                    }
                    navigationItem.rightBarButtonItem = UIBarButtonItem(image: UIImage(systemName: "ellipsis.circle"),
                                                                       menu: UIMenu(children: [rewrite]))
                    navigationItem.rightBarButtonItem?.accessibilityLabel = String(localized: "Guide options")
                }
            }
            for (index, stop) in guide.stops.enumerated() {
                let heading = "\(index + 1). " + (stop["title"].string ?? "")
                rows.append(Row(title: heading, symbol: selected == index ? "chevron.down" : "chevron.right", action: .stop(index)))
                if selected == index { append(stop: stop, index: index, guide: guide) }
            }
        }
        tableView.reloadData()
    }

    private func append(stop: JSON, index: Int, guide: ReviewGuide) {
        func markdown(_ text: String?, title: String = "") {
            guard let text, !text.isEmpty || !title.isEmpty else { return }
            rows.append(Row(title: title, detail: text, markdown: true))
        }
        markdown(stop["summary"].string)
        let attention = stop["attention"]
        let label = switch attention["kind"].string {
        case "tradeoff": String(localized: "Tradeoff")
        case "contract": String(localized: "Contract")
        case "product": String(localized: "Product")
        case "accessibility": String(localized: "Accessibility")
        default: String(localized: "Risk")
        }
        markdown(attention["note"].string, title: label)
        for (location, caption) in guide.excerpts(at: index) {
            markdown(caption)
            let preview = previews[location]
            let detail = preview ?? (excerpts != nil ? String(localized: "Loading changes…") : String(localized: "Excerpt unavailable"))
            rows.append(Row(title: location.label, detail: detail, code: preview != nil,
                            action: onFile == nil ? nil : .file(location)))
        }
        if let fileError {
            rows.append(Row(title: String(localized: "Retry excerpts"), detail: fileError, action: .retryFiles))
        }
        for note in stop["notes"].array ?? [] {
            markdown(note["body"].string, title: note["title"].string ?? "")
            guard let path = note["path"].string else { continue }
            let location = ReviewLocation(path: path, line: note["line"].int)
            rows.append(Row(title: location.label, symbol: "text.line.first.and.arrowtriangle.forward",
                            action: guide.current && onFile != nil ? .file(location) : nil))
        }
        for file in stop["files"].array ?? [] {
            guard let path = file["path"].string else { continue }
            rows.append(Row(title: path, detail: file["note"].string, symbol: "doc",
                            action: onFile == nil ? nil : .file(ReviewLocation(path: path))))
        }
        for (offset, question) in (stop["questions"].array ?? []).enumerated() {
            markdown(question.string, title: offset == 0 ? String(localized: "Questions to consider") : "")
        }
        if index + 1 < guide.stops.count {
            rows.append(Row(title: String(localized: "Next stop"), symbol: "arrow.right", action: .stop(index + 1)))
        } else {
            let review = guide.current && guide.head == reviewHead
            rows.append(Row(title: review ? String(localized: "Finish review") : String(localized: "Finish guide"),
                            symbol: "checkmark", action: .finish))
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let row = rows[indexPath.row]
        if row.markdown {
            let cell = tableView.dequeueReusableCell(withIdentifier: "body", for: indexPath) as! ReviewBodyCell
            cell.display(title: row.title, markdown: row.detail ?? "", width: tableView.bounds.width)
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        var content = UIListContentConfiguration.subtitleCell()
        content.text = row.title
        content.textProperties.numberOfLines = 0
        content.secondaryText = row.detail
        content.secondaryTextProperties.numberOfLines = 0
        content.secondaryTextProperties.color = .secondaryLabel
        if row.code {
            if let codeFont { content.secondaryTextProperties.font = codeFont }
            content.secondaryTextProperties.adjustsFontForContentSizeCategory = false
            content.secondaryTextProperties.color = .label
        }
        content.image = row.symbol.flatMap { UIImage(systemName: $0) }
        cell.contentConfiguration = content
        cell.backgroundColor = .appBackground
        cell.selectionStyle = row.action == nil ? .none : .default
        if case .file = row.action { cell.accessoryType = .disclosureIndicator } else { cell.accessoryType = .none }
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch rows[indexPath.row].action {
        case .refresh: load()
        case .generate: load(generate: true)
        case .stop(let index):
            selected = selected == index ? nil : index
            loadExcerpts()
            render()
            if let selected, let row = rows.firstIndex(where: {
                if case .stop(let value) = $0.action { return value == selected }
                return false
            }) {
                tableView.scrollToRow(at: IndexPath(row: row, section: 0), at: .top, animated: false)
            }
        case .file(let location): onFile?(location, guide?.current == true ? guide?.head : nil, files)
        case .retryFiles: loadExcerpts(); render()
        case .finish: onFinish?(guide?.current == true ? guide?.head : nil)
        case nil: break
        }
    }
}
