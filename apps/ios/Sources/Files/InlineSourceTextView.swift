import CryptoKit
import UIKit

struct SourcePosition: Codable, Sendable, Equatable {
    let selection: NSRange
    let anchor: Int
    let distance: CGFloat
    var showsCaret: Bool?
    var horizontalOffset: CGFloat?
}

// A reader saves the top character within its line, never a selection to replace.
struct SourceScroll: Codable {
    enum View: Codable, Equatable {
        case linked, markdown, table(row: Int)
    }

    let column: Int
    let distance: CGFloat
    let horizontalOffset: CGFloat?
    var view: View?
    var lineDigest: Data?
}

#if canImport(UIKit, _version: 9127.0.85)
@available(iOS 27.0, *)
private final class SourceLayoutManager: NSTextLayoutManager {
    private lazy var page = SourceViewport(textLayoutManager: self)
    override var textViewportLayoutController: NSTextViewportLayoutController { page }

    override func invalidateLayout(for range: NSTextRange) {
        page.previous = .null
        super.invalidateLayout(for: range)
    }

    override func invalidateRenderingAttributes(for range: NSTextRange) {
        page.previous = .null
        super.invalidateRenderingAttributes(for: range)
    }
}

// TextKit can redraw every visible paragraph on a one-point scroll. Lay out
// a few more rows in the direction of travel and reuse that page while it fits.
@available(iOS 27.0, *)
private final class SourceViewport: NSTextViewportLayoutController {
    var previous = CGRect.null
    private(set) var extra: CGFloat = 0

    override func layoutViewport() {
        guard let view = delegate as? InlineSourceTextView, view.canReuseSourcePage else {
            // A distant drag away from a caret can keep the previous page's
            // estimated origin. Hit testing then returns the end of the file.
            if let view = delegate as? InlineSourceTextView, view.readingPastCaret,
               !viewportBounds.isEmpty, !viewportBounds.intersects(view.viewportBounds(for: self)),
               let start = textLayoutManager?.textContentManager?.documentRange.location {
                relocateViewport(to: start)
            }
            previous = .null
            super.layoutViewport()
            return
        }
        let rect = view.viewportBounds(for: self)
        let last = previous
        previous = rect
        let step = rect.minY - last.minY
        // Subtracting fractional offsets can change the last bit of the height.
        let vertical = !rect.isEmpty && last.minX == rect.minX && last.width == rect.width &&
            abs(last.height - rect.height) < 0.5 && abs(step) < rect.height
        if vertical, step != 0 || view.isTracking || view.isDragging || view.isDecelerating,
           viewportRange != nil, viewportBounds.contains(rect) { return }

        if vertical, step != 0 { extra = min(120, rect.height / 3) * (step > 0 ? 1 : -1) }
        defer { extra = 0 }
        super.layoutViewport()
    }
}
#endif

final class InlineSourceTextView: AccessibleTextView, FindText, NSTextLayoutManagerDelegate {
    weak var searchBar: ToolFindBar?
    weak var columns: TextColumns?
    private var lineStarts: [Int] = []
    var hasLineNumbers: Bool { !lineStarts.isEmpty }
    // Short source lines can fill several screens below the default character limit.
    override var usesReadingWindow: Bool {
        super.usesReadingWindow || (!isEditable && lineStarts.count > 64)
    }

    private var sourceStorage: NSTextContentStorage?
    private var labels: [UILabel] = []
    private var numberFont = UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)
    private var gutterWidth: CGFloat = 12
    var lineMargins: CGFloat { gutterWidth + textContainerInset.right + 2 * textContainer.lineFragmentPadding }
    private var gutterCover: UIView?
    private weak var keys: SourceKeys?
    private var lastSize = CGSize.zero
    private var visibleCaret: (range: NSRange, distance: CGFloat)?
    private var followedSelection: (range: NSRange, atTop: Bool, distance: CGFloat?)?
    private var pannedLink = false
    private var match: NSRange?
    private var followsMatch = false
    private var markers: [UIView] = []
    fileprivate var readingPastCaret = false
    private var reading: SourcePosition?
    private var positioning = false
    private var repairedViewport = false
    private var checkingViewport = false
    private var highlight: (start: Int, end: Int, view: UIView)? {
        didSet { oldValue?.view.removeFromSuperview() }
    }

    init() {
        // UITextView's class factory can bypass Swift subclass initialization.
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.0, *) {
            let storage = NSTextContentStorage()
            let layout = SourceLayoutManager()
            let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
            storage.addTextLayoutManager(layout)
            layout.textContainer = container
            container.widthTracksTextView = true
            sourceStorage = storage
        }
        #endif
        super.init(frame: .zero, textContainer: sourceStorage?.textLayoutManagers.first?.textContainer)
        backgroundColor = .appBackground
        textColor = .appText
        textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        keyboardDismissMode = .interactive
        accessibilityBeginReading = { [weak self] in self?.beginReadingScroll() }
        accessibilityIdentifier = "file.contents"
        accessibilityLabel = String(localized: "Source")
        autocapitalizationType = .none
        autocorrectionType = .no
        inlinePredictionType = .no
        spellCheckingType = .no
        smartDashesType = .no
        smartQuotesType = .no
        smartInsertDeleteType = .no
        textLayoutManager?.delegate = self
        addGestureRecognizer(ReaderFrames())
        NotificationCenter.default.addObserver(self, selector: #selector(sourceChanged),
                                               name: NSTextStorage.didProcessEditingNotification, object: textStorage)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    // Keep the keys in this column. A system input accessory spans both halves of the Duo.
    func keyboardConstraint(in container: UIView) -> NSLayoutConstraint {
        let row = SourceKeys(editor: self, container: container)
        keys = row
        return row.bottom
    }

    func updateKeyboard() {
        keys?.update()
        // When editing resumes after Find, the keyboard can shorten the view
        // without moving TextKit's drawing surfaces to the new line positions.
        if followedSelection != nil, isFirstResponder, let viewport = textLayoutManager?.textViewportLayoutController,
           bounds.height > 0, viewport.viewportBounds.height > bounds.height + 1 {
            viewport.layoutViewport()
        }
        // UIKit can shrink the editor again after its last text layout when
        // the keyboard moves to the cover. The saved line may only fit now.
        finishAutomaticScroll()
    }

    func revealSelectionOnLayout() {
        readingPastCaret = false
        repairedViewport = false
        reading = nil
        pannedLink = false
        // Undo can return to a paragraph whose height is still an estimate.
        let jump = (undoManager?.isUndoing == true || undoManager?.isRedoing == true)
            && visibleCharacters?.contains(selectedRange.location) == false
        let top = !jump && contentOffset.y <= -adjustedContentInset.top + 0.5
        followedSelection = (selectedRange, top, jump ? readingPage.height / 3 : nil)
        setNeedsLayout()
    }

    func rememberReadingPosition() {
        readingPastCaret = false
        if pannedLink, !isEditable, followedSelection?.range == selectedRange { return }
        // A deliberate scroll chooses the top line even if the caret is still visible.
        reading = sourcePosition
        reading?.showsCaret = false
    }

    // Reattaching a focused editor can animate back to the caret after layout.
    func finishAutomaticScroll() {
        guard !isTracking, !isDecelerating, let reading, reading.selection == selectedRange else { return }
        showAnchor(at: reading.anchor, distance: reading.distance)
    }

    func beginReadingScroll(sideways: Bool = false) {
        readingPastCaret = isEditable && isFirstResponder
        // Panning to read the end of a linked line changes only the column.
        if sideways, !isEditable, followedSelection?.range == selectedRange {
            pannedLink = true
            return
        }
        pannedLink = false
        highlight = nil
        visibleCaret = nil
        followedSelection = nil
        followsMatch = false
        searchBar?.beganReading()
        reading = nil
    }

    override func find(_ sender: Any?) { searchBar?.open() }
    override func findAndReplace(_ sender: Any?) { if isEditable { searchBar?.open(replacing: true) } }
    override func findNext(_ sender: Any?) { searchBar?.forward() }
    override func findPrevious(_ sender: Any?) { searchBar?.back() }

    var searchSource: String { textStorage.string }
    var searchOffset: Int { match?.location ?? selectedRange.location }

    func clearHighlight(keepPosition: Bool) {
        if keepPosition, searchBar?.isHidden == false { rememberReadingPosition() }
        match = nil
        followsMatch = false
        for marker in markers { marker.isHidden = true }
    }

    func showMatch(_ result: NSRange, follow: Bool) {
        guard NSMaxRange(result) <= textStorage.length else { return }
        highlight = nil
        match = result
        followsMatch = follow
        setNeedsLayout()
        guard follow else { return }
        reading = nil
        followedSelection = nil
        selectedRange = result
        revealPosition(at: result.location)
    }

    private func revealPosition(at offset: Int) {
        repairedViewport = false
        // Find centers a range. Scrolling to its estimated rectangle can show a different paragraph in long files.
        if let layout = textLayoutManager, let content = layout.textContentManager,
           let location = content.location(content.documentRange.location, offsetBy: offset),
           let visible = layout.textViewportLayoutController.viewportRange, !visible.contains(location) {
            layout.textViewportLayoutController.relocateViewport(to: location)
        }
    }

    // Draw only the visible part. Changing the document's attributes would
    // mix the search highlight into syntax updates, copied text and Undo.
    private func positionMatch() {
        var used = 0
        var fullyVisible = false
        defer {
            for marker in markers.dropFirst(used) { marker.isHidden = true }
            searchBar?.matchVisibilityChanged(fullyVisible && used > 0)
        }
        guard let match, let visibleCharacters else { return }
        let part = NSIntersectionRange(match, visibleCharacters)
        guard part.length > 0, let from = position(from: beginningOfDocument, offset: part.location),
              let to = position(from: from, offset: part.length), let range = textRange(from: from, to: to) else { return }
        let page = readingPage
        fullyVisible = part == match
        for piece in selectionRects(for: range) where !piece.rect.isEmpty {
            if !page.contains(piece.rect) { fullyVisible = false }
            guard piece.rect.intersects(bounds) else { continue }
            if used == markers.count {
                let marker = UIView()
                marker.isUserInteractionEnabled = false
                marker.backgroundColor = UIColor.systemOrange.withAlphaComponent(0.25)
                marker.layer.borderColor = UIColor.systemOrange.cgColor
                marker.layer.borderWidth = 1
                addSubview(marker)
                markers.append(marker)
            }
            markers[used].frame = piece.rect
            markers[used].isHidden = false
            used += 1
        }
    }

    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        beginReadingScroll()
        return super.accessibilityScroll(direction)
    }

    private func targetRect(for range: UITextRange) -> CGRect {
        let first = caretRect(for: range.start)
        guard !range.isEmpty else { return first }
        let span = first.union(caretRect(for: range.end))
        let page = readingPage
        return span.height <= page.height && span.width <= page.width ? span : first
    }

    private var readingPage: CGRect {
        var page = bounds.inset(by: adjustedContentInset)
        if let columns, columns.bounds.width < bounds.width {
            page.origin.x = columns.contentOffset.x + gutterWidth
            page.size.width = max(0, columns.bounds.width - gutterWidth)
        }
        return page
    }

    private var editingTarget: CGRect? {
        // Show Keyboard can resume a selection from Find. Leave a drag on the
        // selection handles to UIKit unless we explicitly revealed this range.
        guard let range = selectedTextRange, range.isEmpty || followedSelection?.range == selectedRange else { return nil }
        return targetRect(for: range)
    }

    var sourcePosition: SourcePosition? {
        guard bounds.width > 0, bounds.height > 0, selectedRange.location != NSNotFound else { return nil }
        if let reading, reading.selection == selectedRange { return reading }
        guard let (first, distance) = topReadingPosition else { return nil }
        return SourcePosition(selection: selectedRange, anchor: offset(from: beginningOfDocument, to: first),
                              distance: distance,
                              showsCaret: selectedRange.length == 0 ? editingTarget.map {
                                  followedSelection?.range == selectedRange || readingPage.intersects($0)
                              } : nil,
                              horizontalOffset: columns.flatMap { $0.contentOffset.x > 0 ? $0.contentOffset.x : nil })
    }

    func restore(_ saved: SourcePosition) {
        let source = textStorage.mutableString
        func valid(_ offset: Int) -> Bool {
            (0...source.length).contains(offset) &&
                (offset == source.length || source.rangeOfComposedCharacterSequence(at: offset).location == offset)
        }
        let range = saved.selection
        guard valid(range.location), (0...(source.length - range.location)).contains(range.length),
              valid(NSMaxRange(range)), valid(saved.anchor), saved.distance.isFinite else { return }
        beginReadingScroll()
        selectedRange = range
        layoutIfNeeded()
        if let columns, let x = saved.horizontalOffset, x.isFinite {
            columns.contentOffset.x = max(0, min(x, bounds.width - columns.bounds.width))
        }
        showAnchor(at: saved.anchor, distance: saved.distance)
        // A nonempty selection has no insertion caret. Keep the saved top line
        // while the keyboard and syntax layout catch up with the restored text.
        if saved.showsCaret == true { revealSelectionOnLayout() }
        else if abs(saved.distance) > bounds.height {
            // Older bookmarks can point far outside the page. Keep the passage
            // we recovered, so the next width change follows a visible line.
            rememberReadingPosition()
        } else { reading = saved }
    }

    private func lineStart(_ number: Int) -> Int {
        if lineStarts.isEmpty {
            return WorkspaceDocument.range(ofLine: number, in: textStorage.mutableString).location
        }
        let index = max(1, number) - 1
        return index < lineStarts.count ? lineStarts[index] : textStorage.length
    }

    private func digest(ofLine number: Int) -> Data? {
        guard number > 0, number <= lineStarts.count else { return nil }
        let start = lineStarts[number - 1]
        let end = number < lineStarts.count ? lineStarts[number] : textStorage.length
        guard (2...4096).contains(end - start) else { return nil }
        let line = textStorage.mutableString.substring(with: NSRange(start..<end))
        return Data(SHA256.hash(data: Data(line.utf8)))
    }

    // An explicit file link always names its original line. A saved passage can
    // follow an insertion nearby, without storing any of the file's text.
    private func restoredLine(_ number: Int, digest: Data?) -> Int {
        guard let digest, !lineStarts.isEmpty, number > 0, number <= lineStarts.count + 64,
              self.digest(ofLine: number) != digest else { return number }
        var match: Int?
        for candidate in max(1, number - 64)...min(lineStarts.count, number + 64)
            where self.digest(ofLine: candidate) == digest {
            guard match == nil else { return number }
            match = candidate
        }
        return match ?? number
    }

    func preservingSourcePosition(replacingWith source: String?, _ update: () -> Void) {
        // The normal text anchor can follow a large insertion. Keep following a
        // link across the next wrap change if its line is still present.
        let link = source != nil && !isEditable && followedSelection != nil ? readingLocation : nil
        preservingReadingPosition(replacingWith: source, update)
        guard let link, let old = link.line, let scroll = link.scroll, scroll.view == .linked,
              let digest = scroll.lineDigest, let selectedLine else { return }
        if self.digest(ofLine: selectedLine) == digest {
            followedSelection = (selectedRange, false, scroll.distance)
            setNeedsLayout()
        } else {
            let line = restoredLine(old, digest: digest)
            if self.digest(ofLine: line) == digest { restoreScroll(scroll, line: line) }
        }
    }

    var readingLocation: (line: Int?, scroll: SourceScroll?) {
        if isEditable, let selectedLine { return (selectedLine, nil) }
        if followedSelection?.range == selectedRange || (followsMatch && match == selectedRange) {
            let line = selectedLine
            let column = selectedRange.location - (line.map(lineStart) ?? 0)
            let x = pannedLink ? columns?.contentOffset.x : nil
            let distance = followsMatch ? readingPage.height / 3 : followedSelection?.distance ?? 0
            return (line, SourceScroll(column: column, distance: distance, horizontalOffset: x,
                                       view: .linked, lineDigest: line.flatMap(digest(ofLine:))))
        }
        guard hasText, let position = sourcePosition else { return (nil, nil) }
        let line = lineStarts.isEmpty ? nil : firstLine(after: position.anchor)
        let start = line.map(lineStart) ?? 0
        return (line, SourceScroll(column: position.anchor - start, distance: position.distance,
                                   horizontalOffset: position.horizontalOffset, lineDigest: line.flatMap(digest(ofLine:))))
    }

    func restoreScroll(_ scroll: SourceScroll, line: Int?) {
        // The file may have shrunk or changed since it was last open. Large
        // files have no line index, so their column is relative to the start.
        let source = textStorage.mutableString
        let start = line.map { lineStart(restoredLine($0, digest: scroll.lineDigest)) } ?? 0
        var end = source.length
        if line != nil {
            source.getLineStart(nil, end: nil, contentsEnd: &end, for: NSRange(location: start, length: 0))
        }
        var anchor = start + min(max(0, scroll.column), end - start)
        if anchor < source.length { anchor = source.rangeOfComposedCharacterSequence(at: anchor).location }
        if scroll.view == .linked, scroll.distance.isFinite {
            beginReadingScroll()
            showLinkedSelection(NSRange(location: anchor, length: 0), distance: scroll.distance)
            if let columns, let x = scroll.horizontalOffset, x.isFinite {
                pannedLink = true
                columns.contentOffset.x = max(0, min(x, bounds.width - columns.bounds.width))
            }
            return
        }
        restore(SourcePosition(selection: NSRange(location: anchor, length: 0), anchor: anchor,
                               distance: scroll.distance, showsCaret: false, horizontalOffset: scroll.horizontalOffset))
    }

    func revealLine(number: Int, column: DiagnosticColumn? = nil, countsBytes: Bool = true) {
        let start = lineStart(number)
        guard start <= textStorage.length else { return }
        beginReadingScroll()
        var selection = NSRange(location: start, length: 0)
        var end = start
        textStorage.mutableString.getLineStart(nil, end: nil, contentsEnd: &end, for: selection)
        // Only a matching compiler diagnostic can select text for the first keystroke to replace.
        if let column, end > start {
            let line = textStorage.mutableString.substring(with: NSRange(start..<end))
            selection = column.selection(in: line, countsBytes: countsBytes)
            selection.location += start
        }
        showLinkedSelection(selection, distance: readingPage.height / 3)
        let marker = UIView()
        marker.isUserInteractionEnabled = false
        marker.backgroundColor = UIColor.systemYellow.withAlphaComponent(0.2)
        highlight = (start, end, marker)
        addSubview(marker)
        setNeedsLayout()
        Task { [weak self, weak marker] in
            try? await Task.sleep(for: .seconds(3))
            if self?.highlight?.view === marker { self?.highlight = nil }
        }
    }

    private func showLinkedSelection(_ selection: NSRange, distance: CGFloat) {
        repairedViewport = false
        selectedRange = selection
        // A separate scrollRangeToVisible can animate past the anchor or put
        // the highlight over the first page while TextKit estimates the rest.
        UIView.performWithoutAnimation {
            layoutIfNeeded()
            showAnchor(at: selection.location, distance: distance)
        }
        followedSelection = (selection, false, distance)
        setNeedsLayout()
    }

    private func showAnchor(at offset: Int, distance: CGFloat) {
        guard let anchor = position(from: beginningOfDocument, offset: offset) else { return }
        let minimum = -adjustedContentInset.top
        let maximum = contentSize.height - bounds.height + adjustedContentInset.bottom
        let y = caretRect(for: anchor).minY - distance + minimum
        let target = max(minimum, min(y, maximum))
        if abs(contentOffset.y - target) > 0.5 { contentOffset.y = target }
    }

    // If the reader scrolled away from an empty caret, start editing where they are reading.
    var editingSelection: NSRange {
        guard selectedRange.length == 0, followedSelection?.range != selectedRange,
              let caret = selectedTextRange?.start, !readingPage.intersects(caretRect(for: caret)),
              let visible = closestPosition(to: CGPoint(x: (columns?.contentOffset.x ?? 0) + gutterWidth, y: bounds.minY + 12)) else {
            return selectedRange
        }
        return NSRange(location: offset(from: beginningOfDocument, to: visible), length: 0)
    }

    func finishTypingGroup() {
        guard isFirstResponder, markedTextRange == nil, let selection = selectedTextRange, selection.isEmpty,
              let undo = undoManager, undo.canUndo, !undo.canRedo else { return }
        // UIKit coalesces typing across saves and tool switches. An empty replacement ends that
        // group. Exclude the replacement itself so Undo never takes an empty step.
        undo.disableUndoRegistration()
        replace(selection, withText: "")
        undo.enableUndoRegistration()
    }

    // Replacing attributedText resets the insertion point and UIKit's typing undo group.
    // Change only the runs whose style changed, outside the user's undo history.
    func applyCodeStyle(_ styled: NSAttributedString) {
        guard markedTextRange == nil, styled.string.utf8.elementsEqual(text.utf8) else { return }
        let undo = undoManager
        undo?.disableUndoRegistration()
        defer { undo?.enableUndoRegistration() }
        let storage = textStorage
        storage.beginEditing()
        // Keep the dictionaries in Core Foundation. Bridging every token to Swift stalls typing in long files.
        var offset = 0
        while offset < styled.length {
            var range = CFRange(), current = CFRange()
            let desired = CFAttributedStringGetAttributes(styled, offset, &range)
            let existing = CFAttributedStringGetAttributes(storage, offset, &current)
            let end = range.location + range.length
            if current.location + current.length < end || !CFEqual(existing, desired) {
                CFAttributedStringSetAttributes(storage, range, desired, true)
            }
            offset = end
        }
        storage.endEditing()
    }

    nonisolated static func lines(in source: String) -> [Int] {
        scanLines(source as NSString, collect: true) { _, _ in }
    }

    nonisolated func textLayoutManager(_ layout: NSTextLayoutManager, shouldBreakLineBefore location: NSTextLocation,
                                       hyphenating: Bool) -> Bool {
        guard let content = layout.textContentManager as? NSTextContentStorage,
              let text = content.textStorage?.mutableString else { return true }
        let end = content.offset(from: content.documentRange.location, to: location)
        return ChatCode.canBreakLine(before: end, in: text)
    }

    private nonisolated static func scanLines(_ value: NSString, collect: Bool, visit: (Int, Int) -> Void) -> [Int] {
        var result = collect ? [0] : []
        var start = 0
        while start < value.length {
            var end = 0, contentEnd = 0
            value.getLineStart(nil, end: &end, contentsEnd: &contentEnd, for: NSRange(location: start, length: 0))
            visit(start, contentEnd)
            if collect, end > contentEnd { result.append(end) }
            start = end
        }
        return result
    }

    nonisolated static func styleSource(_ source: String, language: String, font: UIFont, indexed: Bool)
        -> sending (NSAttributedString, [Int]?)
    {
        let styled = ChatCode.highlight(source, language: language, font: font)
        let value = source as NSString
        let column = ("0" as NSString).size(withAttributes: [.font: font]).width
        let tabColumns = 4, maxIndent = 8
        let styles = (0...maxIndent).map { indent in
            let style = NSMutableParagraphStyle()
            style.tabStops = []
            style.defaultTabInterval = CGFloat(tabColumns) * column
            // Leave room for code in a narrow pane at accessibility sizes.
            style.headIndent = min(88, CGFloat(indent + 2) * column)
            return style
        }
        var run = 0, indent = 0
        func finishRun(at end: Int) {
            guard end > run else { return }
            styled.addAttribute(.paragraphStyle, value: styles[indent], range: NSRange(run..<end))
        }

        styled.beginEditing()
        let starts = scanLines(value, collect: !indexed) { start, end in
            var columns = 0
            prefix: for i in start..<end {
                switch value.character(at: i) {
                case 32: columns += 1
                case 9: columns = min(maxIndent, columns + tabColumns - columns % tabColumns)
                default: break prefix
                }
                if columns == maxIndent { break }
            }
            guard columns != indent else { return }
            finishRun(at: start)
            run = start
            indent = columns
        }
        finishRun(at: value.length)
        styled.endEditing()
        return (styled, indexed ? nil : starts)
    }

    @objc private func sourceChanged() {
        guard textStorage.editedMask.contains(.editedCharacters) else { return }
        highlight = nil
        reading = nil
        match = nil
        // UIKit restores the selection after this notification on Undo.
        let range = textStorage.editedRange
        if let searchBar, !searchBar.isHidden {
            let start = undoManager?.isRedoing == true ? NSMaxRange(range) : range.location
            searchBar.search(keepingPosition: true, from: start)
        }
        guard hasLineNumbers else { return }
        guard isEditable, textStorage.length <= WorkspaceDocument.formattingLimit else {
            lineStarts = []
            updateGutterWidth()
            setNeedsLayout()
            return
        }
        let delta = textStorage.changeInLength
        // Include one character on each side so splitting or joining CRLF counts correctly.
        let start = max(0, range.location - 1), end = NSMaxRange(range)
        let sample = textStorage.mutableString.substring(with: NSRange(start..<min(end + 1, textStorage.length)))
        let added = Self.lines(in: sample).dropFirst().map { start + $0 }.prefix { $0 <= end }
        let first = firstLine(after: start), next = firstLine(after: end - delta)
        if delta != 0 {
            for i in next..<lineStarts.count { lineStarts[i] += delta }
        }
        lineStarts.replaceSubrange(first..<next, with: added)
        if next - first != added.count { updateGutterWidth() }
        setNeedsLayout()
    }

    func showLines(_ starts: [Int]?, font: UIFont) {
        if let starts { lineStarts = starts }
        numberFont = .monospacedDigitSystemFont(ofSize: max(11, font.pointSize - 2), weight: .regular)
        updateGutterWidth()
        setNeedsLayout()
    }

    private func updateGutterWidth() {
        let digits = max(2, String(lineStarts.count).count)
        let width = ceil(("0" as NSString).size(withAttributes: [.font: numberFont]).width) * CGFloat(digits)
        gutterWidth = lineStarts.isEmpty ? 12 : width + 16
    }

    // The coding keys can shorten the editor after UIKit scrolls to the caret.
    private func keepPosition() {
        let resized = lastSize != bounds.size
        if resized { repairedViewport = false }
        lastSize = bounds.size
        if reading?.selection != selectedRange { reading = nil }
        if followedSelection?.range != selectedRange { followedSelection = nil }
        if reading != nil {
            finishAutomaticScroll()
            return
        }
        if followsMatch, match != selectedRange {
            followsMatch = false
            searchBar?.beganReading()
        }
        if followsMatch {
            visibleCaret = nil
            let top = adjustedContentInset.top, bottom = adjustedContentInset.bottom
            let height = bounds.height - top - bottom
            guard !isTracking, !isDecelerating, height > 0, let range = selectedTextRange else { return }
            let match = targetRect(for: range)
            columns?.reveal(match, gutter: gutterWidth)
            let centered = (bounds.height - match.height) / 2
            let distance = max(top, min(centered, bounds.height - bottom - match.height))
            let end = max(contentSize.height, match.maxY + textContainerInset.bottom)
            let limit = end - bounds.height + adjustedContentInset.bottom
            let target = max(-top, min(match.minY - distance, limit))
            if abs(contentOffset.y - target) > 0.5 { contentOffset.y = target }
            return
        }
        // Keep the chosen line through a resize even if the keyboard closes.
        guard (isEditable && isFirstResponder) || followedSelection != nil,
              bounds.height > 0, var caret = editingTarget else {
            visibleCaret = nil
            return
        }
        // A tap moves the caret without typing. Keep that row through the
        // keyboard's later offset changes, just as we do after a keystroke.
        if resized, followedSelection == nil, let visibleCaret, visibleCaret.range == selectedRange {
            followedSelection = (selectedRange, false, visibleCaret.distance)
        }
        if !isTracking, !isDecelerating, !pannedLink || isEditable { columns?.reveal(caret, gutter: gutterWidth) }
        if followedSelection?.atTop == true, !isTracking, !isDecelerating,
           caret.maxY <= bounds.height - adjustedContentInset.top - adjustedContentInset.bottom {
            // UIKit can center the caret when the keyboard splits, even if the
            // first line and insertion still fit together.
            let top = -adjustedContentInset.top
            if abs(contentOffset.y - top) > 0.5 { contentOffset.y = top }
        } else if followedSelection != nil, !isTracking, !isDecelerating {
            // After rewrapping, distant line positions can still be estimates.
            if !bounds.insetBy(dx: 0, dy: -bounds.height).intersects(caret),
               let layout = textLayoutManager, let content = layout.textContentManager,
               let location = content.location(content.documentRange.location, offsetBy: selectedRange.location) {
                layout.textViewportLayoutController.relocateViewport(to: location)
                caret = editingTarget ?? caret
            }
            // After a fold UIKit can leave the caret on the last visible row,
            // hiding the rest of a wrapped line. Keep its original place on screen.
            let page = bounds.inset(by: adjustedContentInset)
            if followedSelection?.distance == nil, page.contains(caret) {
                followedSelection?.distance = caret.minY - page.minY
            }
            let y: CGFloat
            if let distance = followedSelection?.distance, distance + caret.height <= page.height {
                // The document can get shorter when fewer lines wrap.
                let end = max(contentSize.height, caret.maxY + textContainerInset.bottom)
                y = min(caret.minY - distance, end - page.height)
            } else if caret.minY < page.minY {
                y = caret.minY - 6
            } else if caret.maxY > page.maxY {
                y = caret.maxY + 6 - page.height
            } else {
                y = page.minY
            }
            let target = max(0, y) - adjustedContentInset.top
            if abs(contentOffset.y - target) > 0.5 { contentOffset.y = target }
        }
        let page = readingPage
        visibleCaret = page.intersects(caret) && !isTracking && !isDecelerating
            ? (selectedRange, max(0, caret.minY - page.minY)) : nil
    }

    // After a fold TextKit can put two different paragraphs at the same y.
    // If the tracked character looks visible but belongs to another page, lay
    // out the span between them together, once for this location and size.
    private func scheduleViewportCheck() {
        guard !repairedViewport, !checkingViewport,
              reading != nil || followedSelection != nil || followsMatch else { return }
        checkingViewport = true
        DispatchQueue.main.async { [weak self] in self?.checkViewport() }
    }

    private func checkViewport() {
        checkingViewport = false
        guard !isTracking, !isDecelerating,
              let index = reading?.anchor ?? followedSelection?.range.location ?? (followsMatch ? match?.location : nil),
              let layout = textLayoutManager, let content = layout.textContentManager,
              layout.textViewportLayoutController.viewportBounds.intersects(
                bounds.offsetBy(dx: -textContainerInset.left, dy: -textContainerInset.top)),
              let visible = layout.textViewportLayoutController.viewportRange, !visible.isEmpty,
              let location = content.location(content.documentRange.location, offsetBy: index),
              !visible.contains(location), index < textStorage.length,
              let position = position(from: beginningOfDocument, offset: index),
              bounds.intersects(caretRect(for: position)),
              let target = layout.textLayoutFragment(for: location) else { return }
        repairedViewport = true
        let range = visible.union(target.rangeInElement)
        layout.invalidateLayout(for: range)
        layout.ensureLayout(for: range)
        invalidateReadingWindow()
        setNeedsLayout()
    }

    var selectedLine: Int? {
        lineStarts.isEmpty ? nil : firstLine(after: selectedRange.location)
    }

    private func firstLine(after offset: Int) -> Int {
        var index = 0, end = lineStarts.count
        while index < end {
            let middle = (index + end) / 2
            if lineStarts[middle] <= offset { index = middle + 1 }
            else { end = middle }
        }
        return index
    }

    private var visibleCharacters: NSRange? {
        guard let layout = textLayoutManager, let content = layout.textContentManager,
              let visible = layout.textViewportLayoutController.viewportRange else { return nil }
        let start = content.offset(from: content.documentRange.location, to: visible.location)
        return NSRange(location: start, length: content.offset(from: visible.location, to: visible.endLocation))
    }

    // Only number paragraphs in the laid-out page. Estimated rectangles for
    // nearby offscreen lines can land on top of these labels after a resize.
    private var visibleLines: Range<Int> {
        guard let visible = visibleCharacters else {
            let point = CGPoint(x: textContainerInset.left, y: bounds.minY)
            guard let first = closestPosition(to: point) else { return lineStarts.indices }
            return max(0, firstLine(after: offset(from: beginningOfDocument, to: first)) - 1)..<lineStarts.count
        }
        let start = visible.location, end = NSMaxRange(visible)
        let first = max(0, firstLine(after: start) - 1)
        return first..<firstLine(after: end == textStorage.length ? end : max(start, end - 1))
    }

    private func lineNumberRect(at offset: Int) -> CGRect? {
        // A caret lookup also computes selection geometry. Reuse the first row
        // only when TextKit has laid out this exact line start in the viewport.
        if offset < textStorage.length, let layout = textLayoutManager, let content = layout.textContentManager,
           let location = content.location(content.documentRange.location, offsetBy: offset),
           layout.textViewportLayoutController.viewportRange?.contains(location) == true,
           let fragment = layout.textLayoutFragment(for: location), fragment.state == .layoutAvailable,
           fragment.rangeInElement.location.compare(location) == .orderedSame,
           let row = fragment.textLineFragments.first, row.typographicBounds.height > 0 {
            let origin = fragment.layoutFragmentFrame.origin
            return row.typographicBounds.offsetBy(dx: origin.x + textContainerInset.left, dy: origin.y + textContainerInset.top)
        }
        guard let start = position(from: beginningOfDocument, offset: offset) else { return nil }
        return caretRect(for: start)
    }

    override func layoutSubviews() {
        if textContainerInset.left != gutterWidth { textContainerInset.left = gutterWidth }
        // TextKit can call the viewport delegate inside this layout pass.
        // Position the gutter once, with the final fragments and bounds.
        let nested = positioning
        positioning = true
        if sourceStorage != nil, lastSize.width > 0, lastSize.width != bounds.width, isEditable,
           let layout = textLayoutManager, let content = layout.textContentManager {
            layout.textViewportLayoutController.relocateViewport(to: content.documentRange.location)
        }
        super.layoutSubviews()
        positioning = nested
        positionLines()
    }

    #if canImport(UIKit, _version: 9127.0.85)
    fileprivate var canReuseSourcePage: Bool {
        // Avoid extending the drawing surfaces of a file wider than its pane.
        if let columns, bounds.width > columns.bounds.width + 0.5 { return false }
        return hasLineNumbers && !isEditable && !isFirstResponder && selectedRange.length == 0 &&
            reading == nil && followedSelection == nil && !followsMatch
    }

    @available(iOS 27.0, *)
    override func viewportBounds(for controller: NSTextViewportLayoutController) -> CGRect {
        let rect = super.viewportBounds(for: controller)
        guard let page = controller as? SourceViewport else { return rect }
        if page.extra != 0 { return rect.union(rect.offsetBy(dx: 0, dy: page.extra)) }
        // Measure around a saved line before the first drag after a fold.
        if !isEditable, reading != nil || followedSelection != nil || followsMatch {
            return rect.insetBy(dx: 0, dy: -rect.height / 2)
        }
        return rect
    }

    // TextKit can replace several estimated heights after the view has laid out.
    @available(iOS 27.0, *)
    override func textViewportLayoutControllerDidLayout(_ controller: NSTextViewportLayoutController) {
        super.textViewportLayoutControllerDidLayout(controller)
        positionLines()
    }
    #endif

    private func positionLines() {
        guard !positioning else { return }
        positioning = true
        defer { positioning = false }
        keepPosition()
        scheduleViewportCheck()
        if match != nil { positionMatch() }
        if let highlight,
           let start = position(from: beginningOfDocument, offset: highlight.start),
           let end = position(from: beginningOfDocument, offset: highlight.end) {
            let rect = caretRect(for: start).union(caretRect(for: end))
            highlight.view.frame = CGRect(x: 0, y: rect.minY, width: bounds.width, height: rect.height)
        }
        // Keep the same label on each line as the page scrolls. Only new lines
        // need fresh glyphs. Freeze the pool size while adding rows on a resize.
        let reusable = labels.count
        let left = max(0, columns?.contentOffset.x ?? 0)
        if left > 0, !lineStarts.isEmpty {
            if gutterCover == nil {
                let cover = UIView()
                cover.isUserInteractionEnabled = false
                cover.backgroundColor = .appBackground
                cover.layer.zPosition = 1
                addSubview(cover)
                gutterCover = cover
            }
            gutterCover?.frame = CGRect(x: left, y: bounds.minY, width: gutterWidth, height: bounds.height)
            gutterCover?.isHidden = false
        } else { gutterCover?.isHidden = true }
        var first = 0, used = 0
        func slot(_ row: Int) -> Int { row < reusable ? (first + row) % reusable : row }
        defer {
            for row in used..<labels.count { labels[slot(row)].isHidden = true }
        }
        guard !lineStarts.isEmpty, bounds.height > 0, bounds.width > 0 else { return }
        // Only number the first fragment of a wrapped line.
        for i in visibleLines {
            guard let rect = lineNumberRect(at: lineStarts[i]) else { break }
            guard rect.height > 0, rect.minY <= bounds.maxY else { break }
            guard rect.maxY >= bounds.minY else { continue }
            if used == 0, reusable > 0 { first = i % reusable }
            if used == labels.count {
                let label = UILabel()
                label.isAccessibilityElement = false
                label.isUserInteractionEnabled = false
                label.textColor = .secondaryLabel
                label.textAlignment = .right
                label.layer.zPosition = 2
                labels.append(label)
                addSubview(label)
            }
            let label = labels[slot(used)]
            if label.isHidden { label.isHidden = false }
            if label.font != numberFont { label.font = numberFont }
            if label.tag != i + 1 {
                label.tag = i + 1
                label.text = String(i + 1)
            }
            let frame = CGRect(x: left, y: rect.midY - numberFont.lineHeight / 2,
                               width: textContainerInset.left - 6, height: numberFont.lineHeight)
            if label.frame != frame { label.frame = frame }
            used += 1
        }
    }
}
