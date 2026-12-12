import UIKit

// Search the text in the patch, including tab expansion. Build the row offsets
// once per open search. A query with many hits uses the reader's sparse index.
private struct PatchText: Sendable {
    var text = ""
    var starts: [[Int]] = []
    var partial = false

    @concurrent static func make(_ files: [GitPatch]) async -> Self? {
        var result = Self()
        var offset = 0
        for file in files {
            result.partial = result.partial || file.isPartial
            var section: [Int] = []
            section.reserveCapacity(file.lines.count)
            for line in file.lines {
                guard !Task.isCancelled else { return nil }
                let row = GitLineCell.preview(line)
                if row.clipped { result.partial = true }
                let text = row.text.dropFirst(row.indent)
                section.append(offset)
                result.text.append(contentsOf: text)
                result.text.append("\n")
                offset += text.utf16.count + 1
            }
            result.starts.append(section)
        }
        return result
    }

    func offset(at path: IndexPath?) -> Int {
        guard let path, starts.indices.contains(path.section), starts[path.section].indices.contains(path.row) else { return 0 }
        return starts[path.section][path.row]
    }

    func hit(_ range: NSRange) -> GitDiffFind.Hit? {
        guard let section = starts.lastIndex(where: { ($0.first ?? Int.max) <= range.location }) else { return nil }
        let rows = starts[section]
        var lo = 0, hi = rows.count
        while lo + 1 < hi {
            let mid = (lo + hi) / 2
            if rows[mid] <= range.location { lo = mid } else { hi = mid }
        }
        return GitDiffFind.Hit(path: IndexPath(row: lo, section: section),
                               range: NSRange(location: range.location - rows[lo], length: range.length))
    }
}

final class GitDiffFind: FindBar {
    struct Hit: Sendable {
        let path: IndexPath
        let range: NSRange
    }

    private weak var columns: DiffColumns?
    private var index: Task<PatchText?, Never>?
    private var text: PatchText?
    private var matches: TextMatches?
    private var current = 0
    private var origin: IndexPath?
    private(set) var searching: Task<Void, Never>?
    private(set) var hit: Hit?
    var following = false
    override var showsPart: Bool { text?.partial == true }

    init(columns: DiffColumns) {
        self.columns = columns
        super.init(frame: .zero)
        field.accessibilityIdentifier = "diff.find"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    deinit {
        index?.cancel()
        searching?.cancel()
    }

    func open(_ files: [GitPatch]) {
        if isHidden { reload(files) }
        show()
    }

    func reload(_ files: [GitPatch], keeping selection: Hit? = nil, follow: Bool = true) {
        invalidateFoundResults()
        guard !files.isEmpty else { close(); return }
        origin = columns?.readingPosition?.index
        index = Task { await PatchText.make(files) }
        if !isHidden { search(from: selection, follow: follow) }
    }

    override func invalidateFoundResults() {
        index?.cancel()
        index = nil
        text = nil
        clearMatch()
    }

    private func clearMatch() {
        searching?.cancel()
        searching = nil
        matches = nil
        following = false
        if let hit { columns?.cell(at: hit.path)?.showMatch(nil) }
        hit = nil
    }

    override func queryChanged() { search(from: nil, follow: true) }

    private func search(from selection: Hit?, follow: Bool) {
        clearMatch()
        guard !isHidden, let index, let query = searchQuery() else { showCount(index: 0, total: 0); return }
        showCount(index: 0, total: 0, searching: true)
        following = follow
        searching = Task { [weak self, origin] in
            guard let source = await index.value, !Task.isCancelled else { return }
            let start = source.offset(at: selection?.path ?? origin) + (selection?.range.location ?? 0)
            let (results, offset) = await TextMatches.find(query, in: source.text, from: start)
            guard let self, !Task.isCancelled else { return }
            searching = nil
            text = source
            matches = results
            current = offset
            showResult()
        }
    }

    override func highlightNextResult(in direction: UITextStorageDirection) {
        guard let count = matches?.count, count > 0 else { return }
        current = (current + (direction == .forward ? 1 : -1) + count) % count
        following = true
        showResult()
    }

    private func showResult() {
        let count = matches?.count ?? 0
        showCount(index: current + 1, total: count, part: showsPart ? String(localized: "Partial diff") : nil)
        superview?.setNeedsLayout()
        guard let matches, let text, count > 0 else { return }
        if let hit { columns?.cell(at: hit.path)?.showMatch(nil) }
        hit = text.hit(matches[current])
        if let hit { columns?.cell(at: hit.path)?.showMatch(hit.range) }
        if following { columns?.revealMatch() }
    }
}
