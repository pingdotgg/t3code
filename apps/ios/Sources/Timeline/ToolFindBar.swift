import UIKit

@MainActor
protocol FindText: UITextView {
    var searchSource: String { get }
    var searchOffset: Int { get }
    func showMatch(_ result: NSRange, follow: Bool)
    func clearHighlight(keepPosition: Bool)
}

// A one-letter query can produce millions of matches. Keep enough positions
// to reach any result with a short scan, even when matches are far apart.
struct TextMatches: Sendable {
    let query: TimelineQuery
    let source: String
    var anchors: [(index: Int, range: NSRange)] = []
    var count = 0

    @concurrent static func find(_ query: TimelineQuery, in source: String, from start: Int) async -> (Self, Int) {
        var results = Self(query: query, source: source)
        var first: Int?
        query.visit(in: source) { range in
            if first == nil && range.location >= start { first = results.count }
            let distance = range.location - (results.anchors.last?.range.location ?? 0)
            if results.count.isMultiple(of: 256) || distance >= 16_384 {
                results.anchors.append((results.count, range))
            }
            results.count += 1
            return true
        }
        return (results, first ?? 0)
    }

    subscript(index: Int) -> NSRange {
        let anchor = anchors.last { $0.index <= index }!
        var remaining = index - anchor.index
        var result = anchor.range
        if remaining > 0 {
            query.visit(in: source, from: NSMaxRange(result)) { range in
                result = range
                remaining -= 1
                return remaining > 0
            }
        }
        return result
    }
}

final class ToolFindBar: FindBar {
    private let text: any FindText
    private var parts: OutputParts? { (text as? ToolOutputTextView)?.parts }
    var matchDetail: ((NSRange) -> String?)?
    override var showsPart: Bool { parts != nil || matchDetail != nil }
    private var matches: TextMatches?
    private var current = 0
    private(set) var searching: Task<Void, Never>?
    private var revealResult = true
    var followsResult: Bool { !isHidden && revealResult && (searching != nil || (matches?.count ?? 0) > 0) }
    private var matchVisible = false

    init(text: any FindText) {
        self.text = text
        super.init(frame: .zero)
        field.accessibilityIdentifier = "output.find"
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit { searching?.cancel() }

    func open() { show() }

    override func invalidateFoundResults() {
        searching?.cancel()
        searching = nil
        matches = nil
        text.clearHighlight(keepPosition: true)
    }

    override func queryChanged() { search(keepingPosition: false) }

    func beganReading() {
        guard !isHidden else { return }
        revealResult = false
        matchVisible = false
    }

    func matchVisibilityChanged(_ visible: Bool) {
        guard matchVisible != visible else { return }
        matchVisible = visible
    }

    func search(keepingPosition: Bool, from offset: Int? = nil) {
        guard !isHidden else { return }
        searching?.cancel()
        searching = nil
        matches = nil
        let start = offset ?? text.searchOffset
        text.clearHighlight(keepPosition: false)
        revealResult = !keepingPosition
        matchVisible = false
        guard text.markedTextRange == nil, let query = searchQuery() else { updateResults(); return }
        let source = text.searchSource
        searching = Task { [weak self] in
            let (results, index) = await TextMatches.find(query, in: source, from: start)
            guard let self, !Task.isCancelled else { return }
            searching = nil
            matches = results
            current = index
            updateResults()
        }
        updateResults()
    }

    override func highlightNextResult(in direction: UITextStorageDirection) {
        guard let matches, matches.count > 0 else { return }
        current = (current + (direction == .forward ? 1 : -1) + matches.count) % matches.count
        revealResult = true
        updateResults()
    }

    private func updateResults() {
        var part: String?
        if let matches, matches.count > 0 {
            let result = matches[current]
            text.showMatch(result, follow: revealResult)
            if revealResult { onReveal?() }
            part = matchDetail?(result) ?? parts?.title(at: result.location)
        }
        showCount(index: current + 1, total: matches?.count ?? 0, part: part, searching: searching != nil)
    }
}
