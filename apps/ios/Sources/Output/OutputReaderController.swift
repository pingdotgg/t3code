import UIKit

// On Duo, UIKit can skip a reader update as a fast swipe starts to coast.
// Request frames from first contact until scrolling stops. UIKit still moves
// the text. Fail the gesture immediately so selection and links work as usual.
final class ReaderFrames: UIGestureRecognizer {
    private weak var link: CADisplayLink?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        state = .failed
        guard link == nil else { return }
        let frames = CADisplayLink(target: self, selector: #selector(checkMotion))
        link = frames
        frames.add(to: .main, forMode: .common)
    }

    @objc private func checkMotion() {
        guard let scroll = view as? UIScrollView, scroll.window?.windowScene?.activationState == .foregroundActive,
              scroll.isTracking || scroll.isDragging || scroll.isDecelerating else {
            link?.invalidate()
            link = nil
            return
        }
    }
}

final class ToolOutputTextView: AccessibleTextView, FindText {
    weak var searchBar: ToolFindBar?
    weak var parts: OutputParts?

    override func find(_ sender: Any?) { searchBar?.open() }
    override func findNext(_ sender: Any?) { searchBar?.forward() }
    override func findPrevious(_ sender: Any?) { searchBar?.back() }

    // Follow a result through keyboard changes, or keep a returning part's first line at the top.
    typealias Place = (range: NSRange, distance: CGFloat?)
    private typealias Target = (range: UITextRange, distance: CGFloat?)
    private var target: Target?
    private var scheduled = false
    private var repairedViewport = false
    private var resizing = false
    private var highlightRange: NSRange?
    var followsOutputEnd = false

    var searchSource: String { parts?.source.string ?? textStorage.string }
    var searchOffset: Int { (parts?.offset ?? 0) + (highlightRange?.location ?? selectedRange.location) }

    // Read only on demand. Include wrapped locations, but never interpret a
    // page break in the middle of a path as the start of a relative filename.
    func diagnosticLines(in selection: NSRange? = nil) -> String {
        let string = textStorage.mutableString
        let range: NSRange
        if let selection {
            guard selection.length > 0, NSMaxRange(selection) <= string.length else { return "" }
            range = selection
        } else {
            let visible = bounds.inset(by: adjustedContentInset)
            guard !visible.isEmpty,
                  let start = closestPosition(to: CGPoint(x: visible.minX, y: visible.minY)),
                  let end = closestPosition(to: CGPoint(x: visible.maxX, y: visible.maxY)) else { return "" }
            range = NSRange(location: offset(from: beginningOfDocument, to: start), length: max(0, offset(from: start, to: end)))
        }
        var lines = string.lineRange(for: range)
        if lines.location == 0, let parts, parts.offset > 0 {
            let source = parts.source.string as NSString
            if source.lineRange(for: NSRange(location: parts.offset, length: 0)).location < parts.offset {
                let skip = string.lineRange(for: NSRange(location: 0, length: 0)).length
                lines = NSRange(location: skip, length: lines.length - skip)
            }
        }
        return string.substring(with: lines)
    }

    private var readingTarget: Target? {
        if let target { return target }
        guard bounds.minY + adjustedContentInset.top > 0,
              let (start, distance) = resizing ? visibleReadingPosition : topReadingPosition,
              let range = textRange(from: start, to: start) else { return nil }
        return (range, distance)
    }

    var readingPlace: Place? {
        guard let target = readingTarget else { return nil }
        let range = target.range
        return (NSRange(location: offset(from: beginningOfDocument, to: range.start),
                        length: offset(from: range.start, to: range.end)), target.distance)
    }

    func showMatch(_ result: NSRange, follow: Bool) {
        if !follow, let parts, !parts.contains(result) { return }
        clearHighlight(keepPosition: follow || target?.distance != nil)
        let span = parts?.show(result) ?? result
        textStorage.addAttributes([.underlineStyle: NSUnderlineStyle.thick.rawValue,
                                   .underlineColor: UIColor.warningInk,
                                   .backgroundColor: UIColor.systemOrange.withAlphaComponent(0.25)], range: span)
        highlightRange = span
        guard follow else { return }
        restore((span, nil), select: true)
    }

    func restore(_ place: Place, select: Bool = false) {
        guard let start = position(from: beginningOfDocument, offset: place.range.location),
              let end = position(from: start, offset: place.range.length),
              let range = textRange(from: start, to: end) else { return }
        target = (range, place.distance)
        repairedViewport = false
        if select { selectedTextRange = range }
        else { selectedRange = NSRange(location: place.range.location, length: 0) }
        measureThrough(range.start, unlessVisible: place.distance == nil)
        scheduleMatchCheck()
    }

    // After a distant jump, TextKit can move visible lines when it corrects
    // estimates above them. Invalidate those estimates before measuring.
    private func measureThrough(_ position: UITextPosition, unlessVisible: Bool = false) {
        guard let layout = textLayoutManager, let content = layout.textContentManager,
              let end = content.location(content.documentRange.location, offsetBy: offset(from: beginningOfDocument, to: position)),
              let prefix = NSTextRange(location: content.documentRange.location, end: end) else { return }
        if unlessVisible, layout.textViewportLayoutController.viewportRange?.contains(end) == true { return }
        layout.invalidateLayout(for: prefix)
        layout.ensureLayout(for: prefix)
        invalidateReadingWindow()
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if followsOutputEnd, !isTracking, !isDecelerating {
            let end = max(-adjustedContentInset.top, contentSize.height - bounds.height + adjustedContentInset.bottom)
            if abs(end - contentOffset.y) > 0.5 { contentOffset.y = end }
        }
        scheduleMatchCheck()
    }

    // Measuring the newly visible lines can change the document height
    // after the last layout callback, especially during a keyboard transition.
    override var contentSize: CGSize {
        didSet {
            if oldValue.height != contentSize.height { scheduleMatchCheck() }
        }
    }

    private func scheduleMatchCheck() {
        guard target != nil, !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in self?.revealMatch() }
    }

    private func revealMatch() {
        scheduled = false
        guard let target, window != nil else { return }
        // The keyboard can shorten the view before TextKit updates its visible range.
        if let viewport = textLayoutManager?.textViewportLayoutController, viewport.viewportBounds.height > bounds.height {
            viewport.layoutViewport()
        }
        let match = target.range
        let page = bounds.inset(by: adjustedContentInset)
        guard page.height > 0 else { return }

        // During a resize, relocating again at the scroll limit can clear the viewport.
        let first = match.isEmpty ? caretRect(for: match.start) : firstRect(for: match)
        guard !first.isEmpty else { return }
        // Measure just the two ends. If the result is taller than the pane,
        // show its start and let the reader scroll through the rest.
        let span = first.union(caretRect(for: match.end))
        let rect = span.height <= page.height ? span : first
        if target.distance == nil, let columns = superview as? TextColumns {
            columns.reveal(rect.width <= columns.bounds.width ? rect : caretRect(for: match.start))
        }
        let top = -adjustedContentInset.top
        // After rewrapping, the estimated document can end above the last match.
        let height = max(contentSize.height, rect.maxY + textContainerInset.bottom)
        let bottom = height - bounds.height + adjustedContentInset.bottom
        // Leave a couple of lines above the keyboard when the page and the end of the log allow it.
        let margin = min(2 * first.height, max(0, (page.height - rect.height) / 2))
        if target.distance == nil, rect.minY >= page.minY, rect.maxY <= page.maxY,
           rect.maxY + margin <= page.maxY + 0.5 || contentOffset.y >= bottom - 0.5 {
            checkVisibleMatch()
            return
        }
        let y = target.distance.map { rect.minY - $0 } ?? (rect.midY - page.height / 2)
        let next = max(top, min(y + top, bottom))
        if abs(next - contentOffset.y) > 0.5 { contentOffset.y = next }
        if let distance = target.distance, abs(distance) > page.height {
            // A previous release could save the end of the document as the
            // top row. Anchor the recovered page before rewrapping it again.
            self.target = nil
            self.target = readingTarget
        }
    }

    // After a fold, TextKit can assign the match the same rectangle as an
    // earlier line. If the visible characters disagree, measure them together.
    private func checkVisibleMatch() {
        guard !repairedViewport, let match = target?.range,
              let layout = textLayoutManager, let content = layout.textContentManager else { return }
        let viewport = layout.textViewportLayoutController
        guard viewport.viewportBounds.intersects(bounds.offsetBy(dx: -textContainerInset.left, dy: -textContainerInset.top)),
              let visible = viewport.viewportRange, !visible.isEmpty,
              let start = content.location(content.documentRange.location, offsetBy: offset(from: beginningOfDocument, to: match.start)),
              !visible.contains(start), let end = content.location(start, offsetBy: offset(from: match.start, to: match.end)),
              let target = NSTextRange(location: start, end: end) else { return }
        repairedViewport = true
        let range = visible.union(target)
        layout.invalidateLayout(for: range)
        layout.ensureLayout(for: range)
        invalidateReadingWindow()
        setNeedsLayout()
    }

    func clearHighlight(keepPosition: Bool) {
        if !keepPosition { target = nil }
        selectedRange.length = 0
        if let highlightRange {
            textStorage.beginEditing()
            textStorage.removeAttribute(.underlineStyle, range: highlightRange)
            textStorage.removeAttribute(.underlineColor, range: highlightRange)
            textStorage.removeAttribute(.backgroundColor, range: highlightRange)
            self.highlightRange = nil
            textStorage.endEditing()
        }
        if keepPosition { scheduleMatchCheck() }
    }

    func replaceOutput(_ output: NSAttributedString, in host: UIView, boundaries: [Int]? = nil) {
        let start = min(searchOffset, output.length)
        let keepPosition = searchBar?.followsResult != true
        let next = OutputParts(output, text: self, boundaries: boundaries)
        var resume: Place?
        if parts != nil || next != nil {
            // A refresh can move a part boundary. Keep the absolute character.
            let place = readingPlace
            let offset = min(output.length, (parts?.offset ?? 0) + (place?.range.location ?? 0))
            clearHighlight(keepPosition: false)
            if let parts { next?.keepPlaces(from: parts) }
            parts?.removeFromSuperview()
            parts = next
            var range = NSRange(location: offset, length: 0)
            if let next {
                host.addSubview(next)
                range = next.show(range)
            } else {
                attributedText = output
            }
            host.setNeedsLayout()
            if offset > 0 { resume = (range, place?.distance ?? 0) }
        } else {
            clearHighlight(keepPosition: false)
            if keepPosition { preservingReadingPosition { self.attributedText = output } }
            else { attributedText = output }
        }
        searchBar?.search(keepingPosition: keepPosition, from: start)
        if let resume { restore(resume) }
    }

    func stopFollowingMatch() {
        followsOutputEnd = false
        target = nil
        searchBar?.beganReading()
    }

    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        accessibilityBeginReading?()
        stopFollowingMatch()
        return super.accessibilityScroll(direction)
    }

    override func accessibilityElementDidBecomeFocused() {
        super.accessibilityElementDidBecomeFocused()
        accessibilityBeginReading?()
    }

    override func adjustedContentInsetDidChange() {
        super.adjustedContentInsetDidChange()
        if target != nil { setNeedsLayout() }
    }

    // The other pane can have focus when this view leaves the window. Anchor
    // the visible text before UIKit gives the returning view its new width.
    override var bounds: CGRect {
        get { super.bounds }
        set {
            if newValue.size != bounds.size {
                repairedViewport = false
                // The keyboard can shorten the pane without another text layout.
                scheduleMatchCheck()
            }
            guard !resizing, newValue.width != bounds.width, bounds.width > 0, newValue.width > 0 else {
                super.bounds = newValue
                return
            }
            // Reading the top line can ask Auto Layout to apply this same width again.
            resizing = true
            defer { resizing = false }
            // An animated text container can apply stale geometry when the fold ends.
            UIView.performWithoutAnimation {
                // Rewrapping changes the first word of a line. Reuse the same character
                // on the way back until the reader chooses another position.
                if !isTracking, !isDecelerating, !followsOutputEnd { target = readingTarget }
                if let target {
                    super.bounds = newValue
                    layoutIfNeeded()
                    measureThrough(target.range.end)
                } else {
                    preservingReadingPosition { super.bounds = newValue }
                }
            }
        }
    }
}

class OutputReaderController: UIViewController, UITextViewDelegate {
    let text = ToolOutputTextView(frame: .zero, textContainer: nil)
    private(set) lazy var find = ToolFindBar(text: text)
    var viewport: UIScrollView { text }
    private lazy var outputTop = viewport.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor)

    override func loadView() {
        text.backgroundColor = .appBackground
        // The text starts below both bars. A scroll edge effect would blur the first rows.
        if #available(iOS 26, *) { text.topEdgeEffect.isHidden = true }
        text.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        text.isEditable = false
        text.delegate = self
        text.addGestureRecognizer(ReaderFrames())
        text.accessibilityBeginReading = { [weak self] in self?.text.stopFollowingMatch() }
        text.keyboardDismissMode = .interactive
        text.font = outputFont
        view = UIView()
        view.backgroundColor = .appBackground
        view.addSubview(viewport)
        view.addSubview(find)
        text.searchBar = find
        find.onReveal = { [weak self] in self?.rememberToolPosition() }
        viewport.translatesAutoresizingMaskIntoConstraints = false
        // Before the view joins a window, the keyboard guide has no position.
        let fill = viewport.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor)
        fill.priority = .defaultLow
        NSLayoutConstraint.activate([
            outputTop, fill,
            viewport.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            viewport.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            viewport.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        ])
    }

    func display(_ contents: String) {
        text.replaceOutput(NSAttributedString(string: contents, attributes: [.font: outputFont, .foregroundColor: UIColor.label]), in: view)
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let safe = view.safeAreaLayoutGuide.layoutFrame.insetBy(dx: 8, dy: 0)
        guard !safe.isEmpty else { return }
        text.parts?.isHidden = !find.isHidden
        let bar: UIView? = find.isHidden ? text.parts : find
        let height = bar?.sizeThatFits(safe.size).height ?? 0
        bar?.frame = CGRect(x: safe.minX, y: safe.minY, width: safe.width, height: height)
        outputTop.constant = height
    }

    @objc func findInOutput() { find.open() }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(input: "f", modifierFlags: .command, action: #selector(findInOutput))]
    }

    var outputFont: UIFont {
        ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 13, style: .footnote)
    }

    @objc func updateFont() {
        text.parts?.font = outputFont
        text.preservingReadingPosition {
            text.textStorage.addAttribute(.font, value: outputFont, range: NSRange(location: 0, length: text.textStorage.length))
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingSizes.didChange, object: nil)
    }

    var searchButton: UIBarButtonItem {
        UIBarButtonItem(systemItem: .search, primaryAction: UIAction { [weak self] _ in
            self?.findInOutput()
        })
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        text.stopFollowingMatch()
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        if find.isHidden && textView.selectedRange.length > 0 { text.stopFollowingMatch() }
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        text.stopFollowingMatch()
        return true
    }
}
