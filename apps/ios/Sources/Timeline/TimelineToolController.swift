import UIKit

// Keep potentially large logs out of the scrolling conversation. The server
// strips command output from snapshots, so request it only when opened.
final class TimelineToolController: UIViewController, UITextViewDelegate {
    var openAttachment: ((JSON, [JSON]) -> Void)?
    private let item: TimelineItem
    private let load: ((String) async throws -> JSON)?
    private let text = OutputTextView(frame: .zero, textContainer: nil)
    private var task: Task<Void, Never>?
    private var images: [JSON] = []

    init(item: TimelineItem, load: ((String) async throws -> JSON)?) {
        self.item = item
        self.load = load
        super.init(nibName: nil, bundle: nil)
        title = item.title ?? String(localized: "Details")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        text.backgroundColor = .black
        text.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        text.isEditable = false
        text.delegate = self
        text.accessibilityOpenURL = { [weak self] url in
            guard let self, let image = attachment(at: url) else { return }
            openAttachment?(image, images)
        }
        text.isFindInteractionEnabled = true
        text.searchChanged = { [weak self] searching in
            self?.navigationController?.setNavigationBarHidden(searching, animated: false)
        }
        text.keyboardDismissMode = .interactive
        text.keyboardLayoutGuide.usesBottomSafeArea = false
        text.font = outputFont
        view = text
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
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        var actions = [
            UIBarButtonItem(systemItem: .search, primaryAction: UIAction { [weak self] _ in
                self?.text.findInteraction?.presentFindNavigator(showingReplace: false)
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

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        task?.cancel()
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
                text.attributedText = result.text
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

// The sheet's navigation bar can cover the find field above a split keyboard.
private final class OutputTextView: AccessibleTextView {
    var searchChanged: ((Bool) -> Void)?

    override func findInteraction(_ interaction: UIFindInteraction, didBegin session: UIFindSession) {
        super.findInteraction(interaction, didBegin: session)
        searchChanged?(true)
    }

    override func findInteraction(_ interaction: UIFindInteraction, didEnd session: UIFindSession) {
        super.findInteraction(interaction, didEnd: session)
        searchChanged?(false)
    }
}
