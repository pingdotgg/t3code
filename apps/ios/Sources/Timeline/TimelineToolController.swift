import UIKit

private final class ToolOutputTextView: AccessibleTextView {
    weak var searchBar: ToolFindBar?

    override func find(_ sender: Any?) { searchBar?.open() }
    override func findNext(_ sender: Any?) { searchBar?.forward() }
    override func findPrevious(_ sender: Any?) { searchBar?.back() }

    // The keyboard can resize the viewport after Find scrolls. Keep UIKit's
    // exact match until the reader scrolls away or the search changes.
    private var match: UITextRange?
    private var scheduled = false
    private var restoringPosition = false
    private var repairedViewport = false

    override func scrollRangeToVisible(_ range: UITextRange, inDocument document: (any NSCopying & NSObjectProtocol)?) {
        highlight(range)
        guard !restoringPosition else { return }
        match = range
        repairedViewport = false
        selectedTextRange = range
        // Jump once on a new result. After rewrapping, following estimated
        // rectangles alone can scroll through the whole log a page at a time.
        if let index = highlightRange?.location, let layout = textLayoutManager,
           let content = layout.textContentManager,
           let start = content.location(content.documentRange.location, offsetBy: index),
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
        guard !repairedViewport, let highlightRange,
              let layout = textLayoutManager, let content = layout.textContentManager else { return }
        let viewport = layout.textViewportLayoutController
        guard viewport.viewportBounds.intersects(bounds.offsetBy(dx: -textContainerInset.left, dy: -textContainerInset.top)),
              let visible = viewport.viewportRange, !visible.isEmpty,
              let start = content.location(content.documentRange.location, offsetBy: highlightRange.location),
              !visible.contains(start), let end = content.location(start, offsetBy: highlightRange.length),
              let target = NSTextRange(location: start, end: end) else { return }
        repairedViewport = true
        let range = visible.union(target)
        layout.invalidateLayout(for: range)
        layout.ensureLayout(for: range)
        invalidateReadingWindow()
        setNeedsLayout()
    }

    // UIKit's text highlight can stay on the old row after a fold. Draw the
    // marker with the text and keep the original diff and link colors.
    private var highlightRange: NSRange?

    private func highlight(_ range: UITextRange?) {
        if let highlightRange {
            textStorage.beginEditing()
            textStorage.removeAttribute(.underlineStyle, range: highlightRange)
            textStorage.removeAttribute(.underlineColor, range: highlightRange)
            textStorage.removeAttribute(.backgroundColor, range: highlightRange)
            self.highlightRange = nil
            textStorage.endEditing()
        }
        guard let range else { return }
        let span = NSRange(location: offset(from: beginningOfDocument, to: range.start),
                           length: offset(from: range.start, to: range.end))
        textStorage.addAttributes([.underlineStyle: NSUnderlineStyle.thick.rawValue,
                                   .underlineColor: UIColor.systemOrange,
                                   .backgroundColor: UIColor.systemOrange.withAlphaComponent(0.25)], range: span)
        highlightRange = span
    }

    override func clearAllDecoratedFoundText() {
        highlight(nil)
        match = nil
        super.clearAllDecoratedFoundText()
    }

    func replaceOutput(_ output: NSAttributedString) {
        let start = highlightRange?.location ?? selectedRange.location
        let keepPosition = match == nil && (highlightRange != nil || searchBar?.isHidden == true)
        highlight(nil)
        let update = {
            self.attributedText = output
            guard let find = self.searchBar, !find.isHidden else { return }
            self.selectedRange = NSRange(location: min(start, output.length), length: 0)
            find.search()
        }
        guard keepPosition else { return update() }
        restoringPosition = true
        preservingReadingPosition(update)
        restoringPosition = false
    }

    func stopFollowingMatch() { match = nil }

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

// Keep potentially large logs out of the scrolling conversation. The server
// strips command output from snapshots, so request it only when opened.
final class TimelineToolController: UIViewController, UITextViewDelegate {
    var openAttachment: ((JSON, [JSON]) -> Void)?
    var onRead: (() -> Void)?
    private let item: TimelineItem
    private let load: ((String) async throws -> JSON)?
    private let text = ToolOutputTextView(frame: .zero, textContainer: nil)
    private lazy var find = ToolFindBar(text: text)
    private lazy var outputTop = text.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor)
    private var output: NSAttributedString?
    private lazy var copyOutput = UIBarButtonItem(image: UIImage(systemName: "doc.on.doc"), primaryAction:
        UIAction(title: String(localized: "Copy")) { [weak self] _ in self?.copyText() })

    private var task: Task<Void, Never>?
    private var refresh: UIBarButtonItem?
    private var images: [JSON] = []

    init(item: TimelineItem, load: ((String) async throws -> JSON)?) {
        self.item = item
        self.load = load
        super.init(nibName: nil, bundle: nil)
        title = item.title ?? String(localized: "Details")
        edgesForExtendedLayout = [.bottom]
        navigationItem.largeTitleDisplayMode = .never
    }

    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        text.backgroundColor = .black
        text.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        text.isEditable = false
        text.delegate = self
        text.accessibilityBeginReading = { [weak self] in self?.text.stopFollowingMatch() }
        text.accessibilityOpenURL = { [weak self] url in
            guard let self, let image = attachment(at: url) else { return }
            openAttachment?(image, images)
        }
        // UITextView requires Find to be enabled even with a separate search field.
        text.isFindInteractionEnabled = true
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

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let safe = view.safeAreaLayoutGuide.layoutFrame.insetBy(dx: 8, dy: 0)
        guard !safe.isEmpty else { return }
        let height = find.isHidden ? 0 : find.sizeThatFits(safe.size).height
        if !find.isHidden {
            find.frame = CGRect(x: safe.minX, y: safe.minY, width: safe.width, height: height)
        }
        outputTop.constant = height
    }

    @objc func findInOutput() { find.open() }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(input: "f", modifierFlags: .command, action: #selector(findInOutput))]
    }

    private var outputFont: UIFont {
        ReadingSizes.current.codeFont(for: traitCollection.preferredContentSizeCategory, base: 13, style: .footnote)
    }

    @objc private func updateFont() {
        text.textStorage.addAttribute(.font, value: outputFont, range: NSRange(location: 0, length: text.textStorage.length))
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: ReadingSizes.didChange, object: nil)
        var actions = [
            UIBarButtonItem(systemItem: .search, primaryAction: UIAction { [weak self] _ in
                self?.findInOutput()
            }),
            copyOutput
        ]
        let fetch = item.raw["outputOmitted"].bool == true || item.isStreaming
        if fetch && load != nil {
            let button = UIBarButtonItem(image: UIImage(systemName: "arrow.clockwise"), primaryAction:
                UIAction(title: String(localized: "Refresh")) { [weak self] _ in self?.show(fetch: true) })
            refresh = button
            actions.append(button)
        }
        navigationItem.rightBarButtonItems = actions
        show(fetch: fetch)
    }

    deinit { task?.cancel() }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        text.stopFollowingMatch()
        onRead?()
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        text.stopFollowingMatch()
        return true
    }

    private func copyText() {
        guard copyOutput.isEnabled, let output else { return }
        UIPasteboard.general.string = output.string
    }

    private func show(fetch: Bool) {
        task?.cancel()
        copyOutput.isEnabled = false
        if text.text.isEmpty { text.text = item.text }
        refresh?.accessibilityValue = String(localized: "Loading output…")
        refresh?.image = UIImage(systemName: "hourglass")
        let item = self.item
        let font = outputFont
        task = Task { [weak self, load] in
            defer {
                if !Task.isCancelled {
                    self?.refresh?.image = UIImage(systemName: "arrow.clockwise")
                    self?.refresh?.accessibilityValue = nil
                }
            }
            do {
                let raw: JSON
                if fetch, let load { raw = try await load(item.id) } else { raw = item.raw }
                let result = await Self.format(raw, fallback: item.text, font: font)
                guard !Task.isCancelled, let self else { return }
                navigationItem.prompt = raw["exitCode"].int.map { String(localized: "Exit code \($0)") }
                images = result.images
                if output != result.text {
                    output = result.text
                    text.replaceOutput(result.text)
                }
                copyOutput.isEnabled = raw["outputOmitted"].bool != true
                if font != outputFont { updateFont() }
            } catch {
                if !Task.isCancelled { self?.navigationItem.prompt = error.localizedDescription }
            }
        }
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content, let image = attachment(at: url) else { return defaultAction }
        return UIAction { [weak self, images] _ in self?.openAttachment?(image, images) }
    }

    private func attachment(at url: URL) -> JSON? {
        guard url.scheme == "t3-output", let index = url.host.flatMap(Int.init), images.indices.contains(index) else { return nil }
        return images[index]
    }

    @concurrent private static func format(_ raw: JSON, fallback: String, font: UIFont) async -> sending (text: NSAttributedString, images: [JSON]) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        func display(_ value: JSON) -> String? {
            if value == .null { return nil }
            if let string = value.string { return string }
            return (try? encoder.encode(value)).flatMap { String(data: $0, encoding: .utf8) }
        }
        let input = display(raw["input"]) ?? fallback
        let value = raw["output"]
        var images: [JSON] = []
        let output: String?
        if raw["type"] == "dynamic_tool", value != .null {
            let blocks = value.array ?? value["content"].array ?? [value]
            var parts = blocks.compactMap { block -> String? in
                guard block["type"] == "image" else { return block["text"].string ?? display(block) }
                let type = (block["mimeType"].string ?? block["source"]["media_type"].string ?? "").lowercased()
                // The asset endpoint indexes supported raster blocks in wire order.
                if images.count < 8, ["image/gif", "image/jpeg", "image/png", "image/webp"].contains(type),
                   block["source"] == .null || block["source"]["type"] == "base64" {
                    let name = String(localized: "Image \(images.count + 1)")
                    images.append(["name": .string(name), "mimeType": .string(type), "resource": [
                        "_tag": "tool-output-image", "threadId": raw["threadId"], "itemId": raw["id"], "index": .number(Double(images.count))
                    ]])
                }
                return nil
            }
            if value["content"].array != nil, let structured = display(value["structuredContent"]) { parts.append(structured) }
            output = parts.joined(separator: "\n\n")
        } else {
            output = display(value) ?? display(raw["results"])
        }
        var contents = [input, output, raw["diffStr"].string].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n\n")
        if contents.isEmpty && images.isEmpty { contents = String(localized: "No output") }
        if raw["diffStr"].string != nil { return (ChatCode.highlight(contents, language: "diff", font: font), []) }
        contents = contents.replacingOccurrences(of: #"\x1B\[[0-?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
        let result = NSMutableAttributedString(string: contents, attributes: [.font: font, .foregroundColor: UIColor.label])
        for (index, image) in images.enumerated() {
            guard let url = URL(string: "t3-output://\(index)") else { continue }
            result.append(NSAttributedString(string: "\n\n"))
            result.append(NSAttributedString(string: image["name"].string ?? "", attributes: [
                .font: font, .link: url
            ]))
        }
        return (result, images)
    }
}
