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
    private var needsReveal: Bool { !revealResult && !matchVisible }
    private var replacingAll: Task<Void, Never>?
    var onReplacementError: ((String) -> Void)?
    weak var replacementOwner: SourceFileViewController?

    init(text: any FindText) {
        self.text = text
        super.init(frame: .zero)
        field.accessibilityIdentifier = "output.find"
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        searching?.cancel()
        replacingAll?.cancel()
    }

    func open(replacing: Bool = false) {
        if replacing, text.isEditable, replacement == nil {
            let row = SourceReplacement(replace: { [weak self] in self?.replace(all: false) },
                                        replaceAll: { [weak self] in self?.confirmReplacement() })
            row.field.delegate = self
            row.field.addTarget(self, action: #selector(updateEditing), for: .editingChanged)
            addSubview(row)
            replacement = row
        }
        replacement?.isHidden = !replacing || !text.isEditable
        updateEditing()
        show()
    }

    override func invalidateFoundResults() {
        searching?.cancel()
        searching = nil
        replacingAll?.cancel()
        replacingAll = nil
        matches = nil
        text.clearHighlight(keepPosition: true)
    }

    override func queryChanged() { search(keepingPosition: false) }

    func beganReading() {
        guard !isHidden else { return }
        revealResult = false
        matchVisible = false
        updateButtons()
    }

    func matchVisibilityChanged(_ visible: Bool) {
        guard matchVisible != visible else { return }
        matchVisible = visible
        updateButtons()
    }

    func search(keepingPosition: Bool, from offset: Int? = nil) {
        guard !isHidden else { return }
        searching?.cancel()
        searching = nil
        matches = nil
        let start = offset ?? text.searchOffset
        text.clearHighlight(keepPosition: false)
        let undoing = keepingPosition && revealResult && text.undoManager?.isUndoing == true
        revealResult = !keepingPosition || undoing
        matchVisible = false
        replacingAll?.cancel()
        replacingAll = nil
        guard text.markedTextRange == nil, let query = searchQuery() else { updateResults(); return }
        let source = text.searchSource
        searching = Task { [weak self] in
            let (results, index) = await TextMatches.find(query, in: source, from: start)
            guard let self, !Task.isCancelled else { return }
            searching = nil
            matches = results
            current = index
            // Only follow Undo when UIKit selected the restored match. Ordinary
            // typing and Replace All must keep their insertion point.
            if undoing, results.count > 0, results[index] != text.selectedRange { revealResult = false }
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

    @objc func updateEditing() {
        replacingAll?.cancel()
        replacingAll = nil
        updateButtons()
    }

    private func updateButtons() {
        guard let replacement, replacingAll == nil else { return }
        let editable = text.isEditable && field.markedTextRange == nil && text.markedTextRange == nil
        replacement.enable(editable ? matches?.count ?? 0 : 0, showFirst: needsReveal)
    }

    private func confirmReplacement() {
        guard let replacementOwner, let replacement, let matches, matches.count > 0 else { return }
        replacement.confirm(in: replacementOwner, query: matches.query, count: matches.count) { [weak self] value in
            guard let self, self.matches?.query == matches.query, canApply(to: matches.source),
                  field.text?.utf8.elementsEqual(matches.query.text.utf8) == true,
                  (self.replacement?.field.text ?? "").utf8.elementsEqual(value.utf8) else { return }
            replace(all: true)
        }
    }

    private func replace(all: Bool) {
        guard replacingAll == nil, let replacement, !replacement.isHidden, replacement.field.markedTextRange == nil,
              let matches, matches.count > 0, text.isEditable else { return }
        let value = replacement.field.text ?? ""
        let selected = matches[current]
        if !all {
            // A scroll or Undo can leave the current match outside the pane.
            if needsReveal {
                revealResult = true
                updateResults()
                return
            }
            guard canApply(to: matches.source),
                  let start = text.position(from: text.beginningOfDocument, offset: selected.location),
                  let end = text.position(from: start, offset: selected.length),
                  let range = text.textRange(from: start, to: end) else { return }
            text.replace(range, withText: value)
            search(keepingPosition: false, from: selected.location + value.utf16.count)
            return
        }
        replacement.enable(0, showFirst: false)
        replacingAll = Task { [weak self] in
            let result = await matches.query.replacingAll(in: matches.source, with: value, current: selected)
            guard let self, !Task.isCancelled else { return }
            replacingAll = nil
            updateButtons()
            guard let result else {
                onReplacementError?(String(localized: "This file would exceed the 1 MiB limit."))
                return
            }
            guard canApply(to: matches.source) else { return }
            (text as? InlineSourceTextView)?.replaceDocument(with: result.text, caret: result.position)
        }
    }

    // An edit, Undo or a save can finish while the replacement is being prepared.
    private func canApply(to original: String) -> Bool {
        !isHidden && text.isEditable && text.markedTextRange == nil && field.markedTextRange == nil &&
            replacement?.field.markedTextRange == nil && text.searchSource.utf8.elementsEqual(original.utf8)
    }

    private func updateResults() {
        updateButtons()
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
