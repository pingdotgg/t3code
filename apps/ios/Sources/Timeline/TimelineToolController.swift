import UIKit

// Keep potentially large logs out of the scrolling conversation. The server
// strips command output from snapshots, so request it only when opened.
final class TimelineToolController: OutputReaderController {
    var openAttachment: ((JSON, [JSON]) -> Void)?
    private let item: TimelineItem
    private let load: ((String) async throws -> JSON)?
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

    override func viewDidLoad() {
        super.viewDidLoad()
        text.accessibilityOpenURL = { [weak self] url in
            guard let self, let image = attachment(at: url) else { return }
            openAttachment?(image, images)
        }
        var actions = [searchButton, copyOutput]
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
                    text.replaceOutput(result.text, in: view)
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
