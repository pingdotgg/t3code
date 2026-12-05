import UIKit

struct TimelineMatch: Equatable, Sendable {
    let id: String
    let range: NSRange
}

struct TimelineQuery: Equatable, Sendable {
    let text: String
    let options: NSString.CompareOptions
    let matchStart: Bool
    let matchEnd: Bool

    func ranges(in string: String) -> [NSRange] {
        var results: [NSRange] = []
        visit(in: string) { results.append($0); return true }
        return results
    }

    func visit(in string: String, from start: Int = 0, while visit: (NSRange) -> Bool) {
        guard !text.isEmpty else { return }
        let source = string as NSString
        let word = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_"))
        func isWord(_ index: Int) -> Bool {
            guard index >= 0, index < source.length, let scalar = UnicodeScalar(source.character(at: index)) else { return false }
            return word.contains(scalar)
        }
        var offset = start
        while offset < source.length && !Task.isCancelled {
            let range = source.range(of: text, options: options, range: NSRange(location: offset, length: source.length - offset))
            guard range.location != NSNotFound, range.length > 0 else { break }
            offset = NSMaxRange(range)
            if matchStart && isWord(range.location - 1) { continue }
            if matchEnd && isWord(offset) { continue }
            if !visit(range) { break }
        }
    }
}

// Search the text a reader sees. Markdown delimiters and link destinations
// must not shift highlight offsets. Keep this cache only while Find is open.
private actor TimelineSearchIndex {
    private struct Document {
        let revision: UInt64
        let text: String
        let query: TimelineQuery
        let ranges: [NSRange]
    }
    private var documents: [String: Document] = [:]
    private var metrics: TimelineMetrics?

    func matches(_ query: TimelineQuery, items: [TimelineItem], metrics: TimelineMetrics,
                 entryID: String?) -> (matches: [TimelineMatch], target: String?) {
        if self.metrics != metrics {
            documents.removeAll()
            self.metrics = metrics
        }
        var results: [TimelineMatch] = []
        var target: String?
        for item in items {
            guard !Task.isCancelled else { return ([], nil) }
            if let entryID, target == nil, item.id == entryID || item.raw["messageId"].string == entryID { target = item.id }
            guard !item.text.isEmpty else { continue }
            let text: String
            if let cached = documents[item.id], cached.revision == item.revision {
                if cached.query == query {
                    results.append(contentsOf: cached.ranges.map { TimelineMatch(id: item.id, range: $0) })
                    continue
                }
                text = cached.text
            } else {
                switch item.kind {
                case .user, .assistant, .plan, .reasoning:
                    text = autoreleasepool {
                        ChatMarkdown.render(item.text, category: metrics.category, width: metrics.textWidth(user: item.kind == .user),
                                            interactive: true, previews: metrics.workspacePreviews, sizes: metrics.sizes).string
                    }
                default: text = item.text
                }
            }
            let ranges = query.ranges(in: text)
            guard !Task.isCancelled else { return ([], nil) }
            documents[item.id] = Document(revision: item.revision, text: text, query: query, ranges: ranges)
            results.append(contentsOf: ranges.map { TimelineMatch(id: item.id, range: $0) })
        }
        return (results, target)
    }
}

final class TimelineFindSession: UIFindSession {
    weak var interaction: UIFindInteraction?
    var onHighlight: ((TimelineMatch?, String?) -> Void)?
    var findEntry: ((String) async throws -> String?)?
    var loadEarlier: (() -> Void)?
    var showMore: ((Bool) -> Void)?
    private struct Destination {
        let query: String
        var entryID: String?
        var checkedServer = false
        var pages = 2
        var lastPage: TimelinePages?
    }
    private var destination: Destination?
    private(set) var lookup: Task<Void, Never>?
    private var pages = TimelinePages()
    private var hasEarlier: Bool { pages.next != nil }
    private var loadingEarlier = false
    private var isCached = false
    private var canLoad: Bool { hasEarlier && !loadingEarlier && !isCached }
    private var revealedItem: String?
    var isSeeking: Bool { destination != nil }
    var historyTarget: String? { revealedItem == nil ? destination?.entryID : nil }
    private let index = TimelineSearchIndex()
    private var items: [TimelineItem] = []
    private var metrics = TimelineMetrics(width: 0, category: .large)
    private var query: TimelineQuery?
    private var matches: [TimelineMatch] = []
    private var current = NSNotFound
    private(set) var searching: Task<Void, Never>?

    override var resultCount: Int { matches.count }
    override var highlightedResultIndex: Int { current }

    func update(items: [TimelineItem], metrics: TimelineMetrics, pages: TimelinePages, loadingEarlier: Bool, isCached: Bool) {
        self.items = items
        self.metrics = metrics
        self.pages = pages
        self.loadingEarlier = loadingEarlier
        self.isCached = isCached
        search()
    }

    func seek(_ query: String, messageID: String?) {
        stopSeeking()
        current = NSNotFound
        onHighlight?(nil, nil)
        destination = Destination(query: query, entryID: messageID)
        performSearch(query: query, options: nil)
    }

    private func stopSeeking() {
        guard destination != nil || lookup != nil else { return }
        lookup?.cancel()
        lookup = nil
        destination = nil
        revealedItem = nil
        showMore?(false)
    }

    func continueSearch() {
        guard let query, canLoad else { return }
        // A server lookup may return the match already on screen. Read one
        // missing page directly and keep the current match as the list grows.
        if (destination == nil && !matches.isEmpty) || revealedItem != nil {
            stopSeeking()
            showMore?(false)
            loadEarlier?()
            return
        }
        if destination == nil { destination = Destination(query: query.text, entryID: nil) }
        destination?.pages = 1
        destination?.lastPage = nil
        showMore?(false)
        search()
    }

    // A stale server match must not download an entire conversation. Stop
    // after two pages or a failed page and let the reader continue explicitly.
    private func requestHistory() {
        guard canLoad, lookup == nil, let target = destination else { return }
        if target.entryID == nil, !target.checkedServer, let findEntry {
            destination?.checkedServer = true
            lookup = Task { [weak self] in
                let id = try? await findEntry(target.query)
                guard let self, !Task.isCancelled else { return }
                lookup = nil
                destination?.entryID = id
                search()
            }
            return
        }
        guard target.pages > 0, target.lastPage != pages else { showMore?(true); return }
        destination?.pages -= 1
        destination?.lastPage = pages
        showMore?(false)
        loadEarlier?()
    }

    override func performSearch(query: String, options: UITextSearchOptions?) {
        guard !query.isEmpty else { invalidateFoundResults(); return }
        if destination?.query != query {
            stopSeeking()
            showMore?(false)
        }
        let method = options?.wordMatchMethod ?? .contains
        self.query = TimelineQuery(text: query, options: options?.stringCompareOptions ?? [.caseInsensitive, .diacriticInsensitive],
                                   matchStart: method != .contains, matchEnd: method == .fullWord)
        search()
    }

    private func search() {
        guard let query else { return }
        searching?.cancel()
        searching = Task { [weak self, items, metrics, index, targetID = destination?.entryID] in
            let result = await index.matches(query, items: items, metrics: metrics, entryID: targetID)
            guard let self, !Task.isCancelled else { return }
            searching = nil
            let previous = matches.indices.contains(current) ? matches[current] : nil
            matches = result.matches
            if let target = result.target {
                current = matches.firstIndex { $0.id == target } ?? NSNotFound
                let selected = matches.indices.contains(current) ? matches[current] : nil
                // Server snippets can match separate words. Reveal the source
                // message even when Find cannot highlight a literal phrase.
                if selected != previous || revealedItem != target { onHighlight?(selected, target) }
                if selected != nil && !isCached { stopSeeking() }
                else { revealedItem = target }
                showMore?(canLoad)
            } else if destination != nil, targetID != nil || matches.isEmpty, isCached || hasEarlier || items.isEmpty {
                current = NSNotFound
                revealedItem = nil
                if previous != nil { onHighlight?(nil, nil) }
                requestHistory()
            } else {
                stopSeeking()
                current = previous.flatMap { self.matches.firstIndex(of: $0) } ?? (matches.isEmpty ? NSNotFound : matches.count - 1)
                let selected = matches.indices.contains(current) ? matches[current] : nil
                if previous != selected { onHighlight?(selected, nil) }
                showMore?(canLoad)
            }
            interaction?.updateResultCount()
        }
    }

    override func highlightNextResult(in direction: UITextStorageDirection) {
        guard !matches.isEmpty else { return }
        stopSeeking()
        showMore?(canLoad)
        if current == NSNotFound { current = direction == .forward ? matches.count - 1 : 0 }
        current = (current + (direction == .forward ? 1 : -1) + matches.count) % matches.count
        onHighlight?(matches[current], nil)
        interaction?.updateResultCount()
    }

    override func invalidateFoundResults() {
        searching?.cancel()
        searching = nil
        stopSeeking()
        showMore?(false)
        query = nil
        matches = []
        current = NSNotFound
        onHighlight?(nil, nil)
        interaction?.updateResultCount()
    }
}
