import UIKit

// UIKit can close the old Find bar after moving the same search to a new
// bar on the other display. Only restore results if that search is still open.
private final class ToolFindSession: UITextSearchingFindSession {
    private weak var text: ToolOutputTextView?
    private var interaction: UIFindInteraction? { text?.findInteraction }
    private var search: (query: String, options: UITextSearchOptions?)?
    private var repeatingSearch = false

    init(text: ToolOutputTextView) {
        self.text = text
        super.init(searchableObject: text)
    }

    override func performSearch(query: String, options: UITextSearchOptions?) {
        repeatingSearch = search?.query == query
        // UIKit starts the next search after the selection. Include this match.
        if repeatingSearch { text?.selectedRange.length = 0 }
        search = (query, options)
        super.performSearch(query: query, options: options)
    }

    override func highlightNextResult(in direction: UITextStorageDirection) {
        // An explicit Next or Previous should return to the matches after a manual scroll.
        if !repeatingSearch { text?.scrolledAway = false }
        repeatingSearch = false
        super.highlightNextResult(in: direction)
    }

    func refresh() {
        guard let search, let interaction, interaction.searchText == search.query else { return }
        performSearch(query: search.query, options: search.options)
        highlightNextResult(in: .forward)
        interaction.updateResultCount()
    }

    override func invalidateFoundResults() {
        let previous = resultCount > 0 ? search : nil
        search = nil
        super.invalidateFoundResults()
        guard let previous else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self, search == nil, let interaction, interaction.isFindNavigatorVisible,
                  interaction.activeFindSession === self, interaction.searchText == previous.query else { return }
            search = previous
            refresh()
        }
    }
}

private final class ToolOutputTextView: AccessibleTextView {
    override func findInteraction(_ interaction: UIFindInteraction, sessionFor view: UIView) -> UIFindSession? {
        ToolFindSession(text: self)
    }

    // The keyboard can resize the viewport after Find scrolls. Keep UIKit's
    // exact match until the reader scrolls away or the search changes.
    private var match: UITextRange?
    private var scheduled = false
    var scrolledAway = false

    override func scrollRangeToVisible(_ range: UITextRange, inDocument document: (any NSCopying & NSObjectProtocol)?) {
        guard !scrolledAway else { return }
        // Let layout place the match once. UIKit's animated scroll can finish
        // after a fold and move the viewport back to its old coordinates.
        match = range
        selectedTextRange = range
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard match != nil, !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in self?.revealMatch() }
    }

    private func revealMatch() {
        scheduled = false
        guard let match, window != nil else { return }
        let page = bounds.inset(by: adjustedContentInset)
        guard page.height > 0 else { return }

        // TextKit can revise distant line heights after Find scrolls or the
        // output rewraps. Lay out only the destination when it is offscreen.
        let index = offset(from: beginningOfDocument, to: match.start)
        let y: CGFloat
        if let layout = textLayoutManager, let content = layout.textContentManager,
           let target = content.location(content.documentRange.location, offsetBy: index),
           layout.textViewportLayoutController.viewportRange?.contains(target) != true {
            y = layout.textViewportLayoutController.relocateViewport(to: target) + textContainerInset.top
        } else {
            let line = firstRect(for: match)
            guard !line.isEmpty, line.minY < page.minY || line.maxY > page.maxY else { return }
            y = line.midY
        }
        let top = -adjustedContentInset.top
        let bottom = contentSize.height - bounds.height + adjustedContentInset.bottom
        let next = max(top, min(y + top - page.height / 2, bottom))
        if abs(next - contentOffset.y) > 0.5 { contentOffset.y = next }
    }

    override func clearAllDecoratedFoundText() {
        match = nil
        super.clearAllDecoratedFoundText()
    }

    func replaceOutput(_ output: NSAttributedString) {
        match = nil
        scrolledAway = false
        attributedText = output
        (findInteraction?.activeFindSession as? ToolFindSession)?.refresh()
    }

    func stopFollowingMatch() {
        scrolledAway = findInteraction?.isFindNavigatorVisible == true
        match = nil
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
    override var frame: CGRect {
        get { super.frame }
        set {
            guard match == nil || findInteraction?.isFindNavigatorVisible != true,
                  newValue.width != bounds.width, bounds.width > 0, newValue.width > 0 else {
                super.frame = newValue
                return
            }
            preservingReadingPosition { super.frame = newValue }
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
    private var task: Task<Void, Never>?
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
        text.isFindInteractionEnabled = true
        text.keyboardDismissMode = .interactive
        text.keyboardLayoutGuide.usesBottomSafeArea = false
        text.font = outputFont
        view = text
        // The keyboard guide can move after the controller's last layout pass.
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardChanged),
                                               name: UIResponder.keyboardDidChangeFrameNotification, object: nil)
    }

    @objc private func keyboardChanged() {
        if text.window != nil { text.setNeedsLayout() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let bottom = text.keyboardLayoutGuide.layoutFrame.height
        let safe = text.safeAreaInsets.bottom - additionalSafeAreaInsets.bottom
        let extra = max(0, bottom - safe)
        if abs(extra - additionalSafeAreaInsets.bottom) > 0.5 { additionalSafeAreaInsets.bottom = extra }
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
                self?.text.findInteraction?.presentFindNavigator(showingReplace: false)
                self?.onRead?()
            }),
            UIBarButtonItem(image: UIImage(systemName: "doc.on.doc"), primaryAction: UIAction(title: String(localized: "Copy")) { [weak self] _ in
                UIPasteboard.general.string = self?.text.text
            })
        ]
        let fetch = item.raw["outputOmitted"].bool == true || item.isStreaming
        if fetch && load != nil {
            actions.append(UIBarButtonItem(systemItem: .refresh, primaryAction: UIAction { [weak self] _ in self?.show(fetch: true) }))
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

    private func show(fetch: Bool) {
        task?.cancel()
        if text.text.isEmpty { text.text = item.text }
        if fetch { navigationItem.prompt = String(localized: "Loading output…") }
        let item = self.item
        let font = outputFont
        task = Task { [weak self, load] in
            do {
                let raw: JSON
                if fetch, let load { raw = try await load(item.id) } else { raw = item.raw }
                let result = await Self.format(raw, fallback: item.text, font: font)
                guard !Task.isCancelled, let self else { return }
                navigationItem.prompt = raw["exitCode"].int.map { String(localized: "Exit code \($0)") }
                images = result.images
                text.replaceOutput(result.text)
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
