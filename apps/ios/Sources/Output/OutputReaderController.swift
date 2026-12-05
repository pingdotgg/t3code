import UIKit

final class ToolOutputTextView: AccessibleTextView {
    weak var searchBar: ToolFindBar?
    weak var parts: OutputParts?

    override func find(_ sender: Any?) { searchBar?.open() }
    override func findNext(_ sender: Any?) { searchBar?.forward() }
    override func findPrevious(_ sender: Any?) { searchBar?.back() }

    // Keep the result in view while the keyboard moves, including when Find closes.
    private var match: UITextRange?
    private var scheduled = false
    private var repairedViewport = false
    private var highlightRange: NSRange?

    var searchSource: String { parts.map { $0.source as String } ?? textStorage.string }
    var searchOffset: Int { (parts?.offset ?? 0) + (highlightRange?.location ?? selectedRange.location) }

    func showMatch(_ result: NSRange, follow: Bool) {
        if !follow, let parts, !parts.contains(result) { return }
        clearHighlight(keepPosition: false)
        let span = parts?.show(result) ?? result
        guard let start = position(from: beginningOfDocument, offset: span.location),
              let end = position(from: start, offset: span.length),
              let range = textRange(from: start, to: end) else { return }
        textStorage.addAttributes([.underlineStyle: NSUnderlineStyle.thick.rawValue,
                                   .underlineColor: UIColor.systemOrange,
                                   .backgroundColor: UIColor.systemOrange.withAlphaComponent(0.25)], range: span)
        highlightRange = span
        guard follow else { return }
        match = range
        repairedViewport = false
        selectedTextRange = range
        // Jump once on a new result. After rewrapping, following estimated
        // rectangles alone can scroll through the whole log a page at a time.
        if let layout = textLayoutManager,
           let content = layout.textContentManager,
           let start = content.location(content.documentRange.location, offsetBy: span.location),
           let visible = layout.textViewportLayoutController.viewportRange, !visible.contains(start) {
            layout.textViewportLayoutController.relocateViewport(to: start)
            setNeedsLayout()
        }
        scheduleMatchCheck()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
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
        guard match != nil, !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in self?.revealMatch() }
    }

    private func revealMatch() {
        scheduled = false
        guard let match, window != nil else { return }
        let page = bounds.inset(by: adjustedContentInset)
        guard page.height > 0 else { return }

        // During a resize, relocating again at the scroll limit can clear the viewport.
        let first = firstRect(for: match)
        guard !first.isEmpty else { return }
        // Measure just the two ends. If the result is taller than the pane,
        // show its start and let the reader scroll through the rest.
        let span = first.union(caretRect(for: match.end))
        let target = span.height <= page.height ? span : first
        if target.minY >= page.minY, target.maxY <= page.maxY {
            checkVisibleMatch()
            return
        }
        let top = -adjustedContentInset.top
        // After rewrapping, the estimated document can end above the last match.
        let height = max(contentSize.height, target.maxY + textContainerInset.bottom)
        let bottom = height - bounds.height + adjustedContentInset.bottom
        let next = max(top, min(target.midY + top - page.height / 2, bottom))
        if abs(next - contentOffset.y) > 0.5 { contentOffset.y = next }
    }

    // After a fold, TextKit can assign the match the same rectangle as an
    // earlier line. If the visible characters disagree, measure them together.
    private func checkVisibleMatch() {
        guard !repairedViewport, let match,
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
        if !keepPosition { match = nil }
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

    func replaceOutput(_ output: NSAttributedString) {
        let start = highlightRange?.location ?? selectedRange.location
        let keepPosition = match == nil && (highlightRange != nil || searchBar?.isHidden == true)
        clearHighlight(keepPosition: false)
        let update = {
            self.attributedText = output
            guard let find = self.searchBar, !find.isHidden else { return }
            self.selectedRange = NSRange(location: min(start, output.length), length: 0)
            find.search(keepingPosition: keepPosition)
        }
        guard keepPosition else { return update() }
        preservingReadingPosition(update)
    }

    func stopFollowingMatch() {
        match = nil
        searchBar?.beganReading()
    }

    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        stopFollowingMatch()
        return super.accessibilityScroll(direction)
    }

    override func adjustedContentInsetDidChange() {
        super.adjustedContentInsetDidChange()
        if match != nil { setNeedsLayout() }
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
            guard newValue.width != bounds.width, bounds.width > 0, newValue.width > 0 else {
                super.bounds = newValue
                return
            }
            if match != nil {
                // An animated text container can apply a stale height when the fold ends.
                UIView.performWithoutAnimation {
                    super.bounds = newValue
                    layoutIfNeeded()
                }
            } else {
                preservingReadingPosition { super.bounds = newValue }
            }
        }
    }
}

// Both kinds of reader belong to the chat below them when two chats share a window.
protocol ChatOutput: UIViewController {
    var onRead: (() -> Void)? { get set }
    func findInOutput()
}

class OutputReaderController: UIViewController, UITextViewDelegate, ChatOutput {
    var onRead: (() -> Void)?
    let text = ToolOutputTextView(frame: .zero, textContainer: nil)
    private(set) lazy var find = ToolFindBar(text: text)
    private lazy var outputTop = text.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor)

    override func loadView() {
        text.backgroundColor = .black
        text.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        text.isEditable = false
        text.delegate = self
        text.accessibilityBeginReading = { [weak self] in self?.text.stopFollowingMatch() }
        text.keyboardDismissMode = .interactive
        text.font = outputFont
        view = UIView()
        view.backgroundColor = .black
        view.addSubview(text)
        view.addSubview(find)
        text.searchBar = find
        find.onRead = { [weak self] in self?.onRead?() }
        text.translatesAutoresizingMaskIntoConstraints = false
        // Before the view joins a window, the keyboard guide has no position.
        let fill = text.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor)
        fill.priority = .defaultLow
        NSLayoutConstraint.activate([
            outputTop, fill,
            text.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            text.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            text.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        ])
    }

    func display(_ contents: String) {
        guard let parts = OutputParts(contents, text: text) else { text.text = contents; return }
        view.addSubview(parts)
        text.parts = parts
        view.setNeedsLayout()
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
        onRead?()
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        if find.isHidden && textView.selectedRange.length > 0 { text.stopFollowingMatch() }
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        text.stopFollowingMatch()
        return true
    }
}
