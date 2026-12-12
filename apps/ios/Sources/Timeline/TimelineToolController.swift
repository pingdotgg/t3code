import UIKit

// Keep potentially large logs out of the scrolling conversation. The server
// strips command output from snapshots, so request it only when opened.
final class TimelineToolController: OutputReaderController {
    typealias CommandStream = (String) async throws -> AsyncThrowingStream<JSON, Error>?

    struct Bookmark: Codable {
        let itemID: String
        let sourceThread: String?
        let run: String?
        let offset: Int
        let distance: CGFloat?

        func matches(_ item: TimelineItem) -> Bool {
            item.kind == .tool && item.raw["type"] == "command_execution" &&
                item.id == itemID && item.runId == run && item.raw["threadId"].string == sourceThread
        }
    }

    var resumePosition: Bookmark?
    var bookmark: Bookmark? {
        guard item.raw["type"] == "command_execution" else { return nil }
        if let resumePosition { return resumePosition }
        // A live tail can drop its earliest lines. Only a saved result has stable offsets.
        let place = mode == .ready && output != nil ? text.readingPlace : nil
        let offset = mode == .ready ? (text.parts?.offset ?? 0) + (place?.range.location ?? 0) : 0
        return Bookmark(itemID: item.id, sourceThread: item.raw["threadId"].string, run: item.runId,
                        offset: offset, distance: place?.distance)
    }

    var openAttachment: ((JSON, [JSON]) -> Void)?
    var commandStream: CommandStream?
    var commandDirectory: String?
    private var diagnostics: [TerminalLocation] = []
    var onVisibility: ((Bool) -> Void)?
    private let item: TimelineItem
    func displays(_ other: TimelineItem) -> Bool {
        item.id == other.id && item.runId == other.runId && item.raw["threadId"] == other.raw["threadId"] &&
            item.raw["type"] == other.raw["type"]
    }

    var statusText: String? { status.text }
    private let load: ((String) async throws -> JSON)?
    private var output: NSAttributedString?
    private var spaciousLines = false
    private lazy var copyOutput = UIBarButtonItem(image: UIImage(systemName: "doc.on.doc"), primaryAction:
        UIAction(title: String(localized: "Copy")) { [weak self] _ in self?.copyText() })

    private var task: Task<Void, Never>?
    private var refresh: UIBarButtonItem?
    private var groupedControls: Bool?
    private let status = UILabel()
    private var images: [JSON] = []
    private weak var covered: UIView?
    private enum Mode { case loading, following, paused, ready }
    private var mode = Mode.ready
    private var finalTail: CommandTail?
    private var needsFetch: Bool { item.raw["outputOmitted"] == true || item.isStreaming }

    private var canFollow: Bool {
        guard item.raw["type"] == "command_execution", commandStream != nil else { return false }
        // An interrupted command can have a final screen but no persisted output.
        return item.isStreaming || (item.raw["outputOmitted"] != true && item.raw["output"] == .null)
    }

    init(item: TimelineItem, load: ((String) async throws -> JSON)?) {
        self.item = item
        self.load = load
        super.init(nibName: nil, bundle: nil)
        title = item.raw["type"] == "command_execution" ? String(localized: "Command") : item.title ?? String(localized: "Details")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        for name in [UIAccessibility.voiceOverStatusDidChangeNotification, UIAccessibility.switchControlStatusDidChangeNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(updateFont), name: name, object: nil)
        }
        updateLineSpacing()
        text.accessibilityOpenURL = { [weak self] url in
            guard let self else { return }
            if let image = attachment(at: url) { openAttachment?(image, images) }
            else { fileAction(at: url)?.performWithSender(nil, target: nil) }
        }
        text.accessibilityBeginReading = { [weak self] in
            self?.text.stopFollowingMatch()
            self?.pause()
        }
        find.onVisibilityChange = { [weak self] visible in
            if visible { self?.pause() }
        }
        if (needsFetch && load != nil) || canFollow {
            refresh = UIBarButtonItem(primaryAction: UIAction { [weak self] _ in self?.refreshOutput() })
        }
        if !(navigationController is ThreadTools) { installToolbar() }
        show(fetch: needsFetch)
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        guard let tools = navigationController as? ThreadTools, let window = view.window else { return }
        // The Duo cover shares the navigation bar with the system status area.
        let cover = tools.source?.workspace?.hasHinge == true && window.bounds.width < 600
        let group = cover || view.bounds.width < 390 || traitCollection.preferredContentSizeCategory.isAccessibilityCategory
        guard groupedControls != group else { return }
        groupedControls = group
        if group {
            navigationItem.titleMenuProvider = { [weak self] _ in self?.outputMenu() }
            navigationItem.rightBarButtonItems = [searchButton]
        } else {
            navigationItem.titleMenuProvider = nil
            if item.raw["type"] == "command_execution" {
                let compact = tools.source?.workspace?.hasHinge == true && !item.isStreaming
                let options = UIBarButtonItem(image: UIImage(systemName: "ellipsis"), menu: UIMenu(children: [
                    UIDeferredMenuElement.uncached { [weak self] done in
                        done(self?.outputMenu(includingRefresh: compact).children ?? [])
                    }
                ]))
                options.accessibilityLabel = String(localized: "Command actions")
                navigationItem.rightBarButtonItems = [searchButton, compact ? nil : refresh, options].compactMap { $0 }
            } else {
                navigationItem.rightBarButtonItems = [searchButton, copyOutput, refresh].compactMap { $0 }
            }
        }
    }

    private var fileChat: ChatController? {
        // Forks can display their parent's log even when they use a different checkout.
        guard item.raw["type"] == "command_execution", viewIfLoaded?.window != nil,
              let tools = navigationController as? ThreadTools, tools.topViewController === self,
              let chat = tools.activeSource, let id = chat.threadID,
              (item.raw["threadId"].string ?? id) == id,
              tools.context == .init(target: .thread(id), directory: chat.cwd) else { return nil }
        return chat
    }

    private func fileActions(in selection: NSRange? = nil) -> [UIMenuElement] {
        guard let chat = fileChat else { return [] }
        return chat.diagnosticActions(in: text.diagnosticLines(in: selection), from: self) { [weak self, weak chat] in
            guard let chat else { return false }
            return self?.fileChat === chat
        }
    }

    private func fileAction(at url: URL) -> UIAction? {
        guard url.scheme == "t3-diagnostic", let host = url.host, let index = Int(host),
              diagnostics.indices.contains(index), let chat = fileChat,
              commandDirectory?.utf8.elementsEqual(chat.cwd.utf8) == true else { return nil }
        return chat.diagnosticActions(for: [diagnostics[index]], from: self) { [weak self, weak chat] in
            guard let chat else { return false }
            return self?.fileChat === chat
        }.first
    }

    func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
        let files = fileActions(in: range)
        return files.isEmpty ? nil : UIMenu(children: files + suggestedActions)
    }

    private func outputMenu(includingRefresh: Bool = true) -> UIMenu {
        var actions = [UIAction(title: String(localized: "Copy"), image: copyOutput.image,
                                attributes: copyOutput.isEnabled ? [] : .disabled) { [weak self] _ in self?.copyText() }]
        if includingRefresh, let refresh, let title = refresh.accessibilityLabel {
            actions.append(UIAction(title: title, image: refresh.image, attributes: mode == .loading ? .disabled : []) {
                [weak self, mode] _ in
                if self?.mode == mode { self?.refreshOutput() }
            })
        }
        let machine = (navigationController as? ThreadTools)?.source?.machineName
        return UIMenu(title: [machine, statusText].compactMap { $0 }.joined(separator: " · "), children: fileActions() + actions)
    }

    private func refreshOutput() {
        if mode == .following { pause() }
        else {
            if mode == .paused { find.close() }
            show(fetch: true)
        }
    }

    private func installToolbar() {
        let bar = UIToolbar()
        let close = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
        let heading = UILabel()
        heading.text = title
        heading.accessibilityTraits = .header
        heading.font = UIFontMetrics(forTextStyle: .headline).scaledFont(for: .systemFont(ofSize: 17, weight: .semibold), maximumPointSize: 23)
        status.font = UIFontMetrics(forTextStyle: .caption1).scaledFont(for: .systemFont(ofSize: 12), maximumPointSize: 18)
        heading.adjustsFontForContentSizeCategory = true
        status.adjustsFontForContentSizeCategory = true
        heading.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.textColor = .secondaryLabel
        status.isHidden = true
        let labels = UIStackView(arrangedSubviews: [heading, status])
        labels.axis = .vertical
        let caption = UIBarButtonItem(customView: labels)
        if #available(iOS 26, *) { caption.hidesSharedBackground = true }
        bar.items = [close, .fixedSpace(4), caption, .flexibleSpace(), refresh, copyOutput, searchButton].compactMap { $0 }
        bar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bar)
        additionalSafeAreaInsets.top = 68
        NSLayoutConstraint.activate([
            bar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            bar.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            bar.heightAnchor.constraint(equalToConstant: 68)
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if task?.isCancelled == true, mode == .following || mode == .loading {
            show(fetch: needsFetch)
        }
        guard !(navigationController is ThreadTools) else { return }
        onVisibility?(true)
        // A page sheet leaves the conversation in the window. Its controls
        // must not remain in the reading order behind this modal reader.
        guard let presenter = presentingViewController?.viewIfLoaded,
              !presenter.accessibilityElementsHidden else { return }
        covered = presenter
        presenter.accessibilityElementsHidden = true
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        covered?.accessibilityElementsHidden = false
        covered = nil
        onVisibility?(false)
        task?.cancel()
    }

    private func copyText() {
        guard copyOutput.isEnabled, let output else { return }
        UIPasteboard.general.string = output.string
    }

    private func setMode(_ mode: Mode, _ message: String? = nil) {
        status.text = message
        status.isHidden = message == nil
        (navigationController as? ThreadTools)?.updateMachineSubtitle(self)
        self.mode = mode
        let action: (String, String) = switch mode {
        case .loading: ("hourglass", String(localized: "Loading output…"))
        case .following: ("pause", String(localized: "Pause live output"))
        case .paused: ("arrow.down.to.line", String(localized: "Jump to latest output"))
        case .ready: ("arrow.clockwise", String(localized: "Refresh"))
        }
        refresh?.image = UIImage(systemName: action.0)
        refresh?.accessibilityLabel = action.1
    }

    private func pause() {
        text.followsOutputEnd = false
        guard mode == .following else { return }
        // The next subscription starts with a complete tail, including the
        // cursor and partial escape sequence. No history can build up here.
        task?.cancel()
        setMode(.paused, String(localized: "Output paused"))
    }

    override func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        super.scrollViewWillBeginDragging(scrollView)
        resumePosition = nil
        pause()
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { rememberToolPosition() }
    func scrollViewDidScrollToTop(_ scrollView: UIScrollView) { rememberToolPosition() }
    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { rememberToolPosition() }
    }

    override func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        pause()
        return super.scrollViewShouldScrollToTop(scrollView)
    }

    override func textViewDidChangeSelection(_ textView: UITextView) {
        super.textViewDidChangeSelection(textView)
        if textView.selectedRange.length > 0 { pause() }
    }

    // Each line is a separate reading stop with Copy and Select actions.
    // Space the actual text out so adjacent touch regions don't overlap.
    private func presented(_ value: NSAttributedString) -> NSAttributedString {
        guard spaciousLines else { return value }
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = 44
        let text = NSMutableAttributedString(attributedString: value)
        text.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: text.length))
        return text
    }

    override func updateFont() {
        updateLineSpacing()
        super.updateFont()
    }

    private func updateLineSpacing() {
        let spaced = traitCollection.preferredContentSizeCategory.isAccessibilityCategory ||
            UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning
        guard spaced != spaciousLines else { return }
        spaciousLines = spaced
        guard let output else { return }
        text.replaceOutput(presented(output), in: view)
        if mode == .following { showEnd() }
    }

    private func showLive(_ tail: CommandTail) {
        guard !Task.isCancelled else { return }
        resumePosition = nil
        let label = tail.truncated ? String(localized: "Recent lines only") : String(localized: "Running")
        if mode != .following || status.text != label { setMode(.following, label) }
        let content = [item.text, tail.text].filter { !$0.isEmpty }.joined(separator: "\n\n")
        let result = NSAttributedString(string: content, attributes: [.font: outputFont, .foregroundColor: UIColor.label])
        output = result
        if text.parts == nil { text.attributedText = presented(result) }
        else { text.replaceOutput(presented(result), in: view) }
        copyOutput.isEnabled = !content.isEmpty
        showEnd()
    }

    private func showEnd() {
        guard let output, output.length > 0 else { return }
        let end = NSRange(location: output.length, length: 0)
        text.stopFollowingMatch()
        _ = text.parts?.show(end)
        text.followsOutputEnd = true
        text.setNeedsLayout()
    }

    private func show(fetch: Bool) {
        task?.cancel()
        text.followsOutputEnd = false
        copyOutput.isEnabled = false
        if text.text.isEmpty { text.text = item.text }
        let item = self.item
        let font = outputFont
        let stream = finalTail == nil && canFollow && find.isHidden ? commandStream : nil
        // Opening Find or selecting text must pause even before the first frame arrives.
        if stream != nil { setMode(.following, String(localized: "Loading output…")) }
        else { setMode(.loading) }
        task = Task { [weak self, load, commandStream, finalTail, commandDirectory] in
            var final = finalTail
            var followed = false
            if let stream {
                do {
                    if let frames = try await stream(item.id) {
                        guard !Task.isCancelled else { return }
                        final = try await CommandTail.follow(frames) { [weak self] tail in self?.showLive(tail) }
                        guard !Task.isCancelled else { return }
                        self?.finalTail = final
                        followed = item.isStreaming
                    }
                } catch {
                    if Task.isCancelled { return }
                    // A host can lose its event stream. Its saved item is still readable.
                }
            }
            do {
                var raw: JSON
                var loadError: String?
                if fetch, let load {
                    do { raw = try await load(item.id) }
                    catch {
                        guard let final, !final.text.isEmpty else { throw error }
                        raw = item.raw
                        loadError = error.localizedDescription
                    }
                } else { raw = item.raw }
                try Task.checkCancellation()
                // The host caps the saved detail at 256 KiB. A failed check
                // can appear only in the last lines, even after the command ends.
                let capped = item.raw["type"] == "command_execution"
                    && raw["output"].string?.hasSuffix("\n… output truncated for transport") == true
                if capped, final == nil, !item.isStreaming, let commandStream,
                   let frames = try? await commandStream(item.id) {
                    final = try? await CommandTail.follow(frames) { _ in }
                    try Task.checkCancellation()
                    self?.finalTail = final
                }
                var message = raw["exitCode"].int.map { String(localized: "Exit code \($0)") }
                let status = raw["status"].string ?? item.status
                if message == nil, item.raw["type"] == "command_execution", status == "failed" || status == "error" {
                    message = String(localized: "Failed")
                }
                if capped, let first = raw["output"].string, let final, !final.text.isEmpty {
                    raw["output"] = .string([first, String(localized: "Recent lines only"), final.text].joined(separator: "\n\n"))
                } else if let final, raw["output"] == .null, !final.text.isEmpty {
                    raw["output"] = .string(final.text)
                    if final.truncated {
                        message = [message, String(localized: "Recent lines only")].compactMap { $0 }.joined(separator: " · ")
                    }
                } else if stream != nil, raw["output"] == .null, final == nil, let self, output != nil, !Task.isCancelled {
                    setMode(.paused, String(localized: "Output paused"))
                    copyOutput.isEnabled = true
                    return
                }
                let result = await Self.format(raw, fallback: item.text, font: font, directory: commandDirectory)
                guard !Task.isCancelled, let self else { return }
                setMode(.ready, loadError ?? message)
                images = result.images
                diagnostics = result.diagnostics
                if output != result.text {
                    output = result.text
                    text.replaceOutput(presented(result.text), in: view)
                }
                if followed { showEnd() }
                else if let saved = resumePosition, saved.matches(item), saved.offset > 0,
                        saved.offset < result.text.length, saved.distance?.isFinite != false {
                    let offset = (result.text.string as NSString).rangeOfComposedCharacterSequence(at: saved.offset).location
                    let range = NSRange(location: offset, length: 0)
                    text.restore((text.parts?.show(range) ?? range, saved.distance))
                }
                resumePosition = nil
                copyOutput.isEnabled = raw["outputOmitted"].bool != true || raw["output"] != .null
                if font != outputFont { updateFont() }
            } catch {
                guard !Task.isCancelled, let self else { return }
                if output == nil {
                    setMode(.ready, String(localized: "Failed"))
                    display([item.text, error.localizedDescription].filter { !$0.isEmpty }.joined(separator: "\n\n"))
                } else {
                    setMode(.ready, error.localizedDescription)
                    copyOutput.isEnabled = true
                }
            }
        }
    }

    func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        if url.scheme == "t3-diagnostic" { return fileAction(at: url) }
        guard let image = attachment(at: url) else { return defaultAction }
        return UIAction { [weak self, images] _ in self?.openAttachment?(image, images) }
    }

    func textView(_ textView: UITextView, menuConfigurationFor textItem: UITextItem,
                  defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? {
        guard case .link(let url) = textItem.content, url.scheme == "t3-diagnostic" else { return .init(menu: defaultMenu) }
        let source = text.parts?.source ?? textView.textStorage
        let index = (text.parts?.offset ?? 0) + textItem.range.location
        var range = NSRange()
        guard index < source.length, source.attribute(.link, at: index, effectiveRange: &range) as? URL == url else { return nil }
        let output = source.string as NSString
        let location = output.substring(with: range)
        let line = output.substring(with: output.lineRange(for: range)).trimmingCharacters(in: .newlines)
        let copy = UIAction(title: String(localized: "Copy location"), image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.string = location
        }
        let copyLine = UIAction(title: String(localized: "Copy line"), image: UIImage(systemName: "text.alignleft")) { _ in
            UIPasteboard.general.string = line
        }
        let actions = [fileAction(at: url), copy, copyLine].compactMap { $0 }
        return .init(menu: UIMenu(title: fileChat?.checkoutLabel ?? "", children: actions))
    }

    private func attachment(at url: URL) -> JSON? {
        guard url.scheme == "t3-output", let index = url.host.flatMap(Int.init), images.indices.contains(index) else { return nil }
        return images[index]
    }

    @concurrent private static func format(_ raw: JSON, fallback: String, font: UIFont, directory: String?) async
        -> sending (text: NSAttributedString, images: [JSON], diagnostics: [TerminalLocation]) {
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
        if raw["diffStr"].string != nil { return (ChatCode.highlight(contents, language: "diff", font: font), [], []) }
        contents = contents.replacingOccurrences(of: #"\x1B\[[0-?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
        let result = NSMutableAttributedString(string: contents, attributes: [.font: font, .foregroundColor: UIColor.label])
        for (index, image) in images.enumerated() {
            guard let url = URL(string: "t3-output://\(index)") else { continue }
            result.append(NSAttributedString(string: "\n\n"))
            result.append(NSAttributedString(string: image["name"].string ?? "", attributes: [
                .font: font, .link: url
            ]))
        }
        // Parse a completed result off the main thread. Keep live output cheap,
        // and leave menu lookup available for dense logs after the link limit.
        var diagnostics: [TerminalLocation] = []
        if let directory, contents.utf8.contains(UInt8(ascii: ":")) {
            let root = directory.hasSuffix("/") ? directory : directory + "/"
            var remaining = contents[...]
            var offset = 0
            while !remaining.isEmpty && diagnostics.count < 256 && !Task.isCancelled {
                let end = remaining.firstIndex(where: \.isNewline) ?? remaining.endIndex
                let row = remaining[..<end]
                if let (location, match) = TerminalLocation.parse(row, root: root),
                   let url = URL(string: "t3-diagnostic://\(diagnostics.count)") {
                    var range = NSRange(match, in: row)
                    range.location += offset
                    result.addAttribute(.link, value: url, range: range)
                    diagnostics.append(location)
                }
                if end == remaining.endIndex { break }
                offset += remaining[...end].utf16.count
                remaining = remaining[remaining.index(after: end)...]
            }
        }
        return (result, images, diagnostics)
    }
}
