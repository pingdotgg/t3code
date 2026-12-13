import UIKit

struct TimelineMetrics: Equatable {
    let width: CGFloat
    let category: UIContentSizeCategory
    let sizes: ReadingSizes
    let line: CGFloat
    let actionHeight: CGFloat
    let previews: Bool
    let workspacePreviews: Bool

    var bodyFont: UIFont { sizes.bodyFont(for: category) }
    var headerFont: UIFont { sizes.font(.subheadline, for: category) }

    init(width: CGFloat, category: UIContentSizeCategory, previews: Bool = false, workspacePreviews: Bool = false,
         sizes: ReadingSizes = .current) {
        self.previews = previews
        self.workspacePreviews = workspacePreviews
        self.width = max(1, min(760, floor(width) - 36))
        self.category = category
        self.sizes = sizes
        line = ceil(sizes.bodyFont(for: category).lineHeight) + 3
        // Attachment buttons share this height and keep the system text size.
        let actions = sizes.text < ReadingSizes.standardText ? ReadingSizes() : sizes
        actionHeight = max(44, ceil(actions.font(.subheadline, for: category).lineHeight) + 14)
    }

    static let bubbleInset: CGFloat = 14

    func textWidth(user: Bool) -> CGFloat {
        user ? max(1, floor(width * 0.85) - 2 * Self.bubbleInset) : width
    }

    var foldedHeight: CGFloat { max(176, line * 6) }

    func attachmentHeight(_ file: JSON) -> CGFloat {
        let image = file["type"].string == "image" || file["mimeType"].string?.hasPrefix("image/") == true
            || file["_tag"].string == "tool-output-image" || file["resource"]["_tag"].string == "tool-output-image"
        return previews && (image || AttachmentPreview.isMovie(file)) ? max(actionHeight, min(224, width * 0.62)) : actionHeight
    }
}

private typealias AccessoryLine = (control: MarkdownAccessory, frame: CGRect)

final class TimelineText {
    let revision: UInt64
    let metrics: TimelineMetrics
    let string: NSAttributedString
    let references: [URL: SentReference]?
    private let accessories: [AccessoryLine]
    var hasAccessories: Bool { !accessories.isEmpty }
    let size: CGSize
    // A cell can scroll out and come back several updates later. Keep just
    // the common lengths, so TextKit can reuse its layout across missed updates.
    private let prefixes: [(revision: UInt64, length: Int)]

    func unchangedLength(since old: TimelineText) -> Int? {
        guard metrics == old.metrics else { return nil }
        return prefixes.first { $0.revision == old.revision }?.length
    }
    private let liveLayout: TextMeasurement?
    // Hand the first long layout to one cell. A streaming worker must never
    // mutate the TextKit objects after UIKit takes ownership.
    private var prepared: MarkdownLayout?

    @MainActor func takeLayout() -> MarkdownLayout? {
        defer { prepared = nil }
        return prepared
    }

    let isLongReply: Bool

    // Returning to a recent chat needs its visible text and line breaks, not
    // the worker’s mutable TextKit stack or the stream’s edit history.
    init(snapshot text: TimelineText, prepareLayout: Bool = false) {
        revision = text.revision
        isLongReply = text.isLongReply
        metrics = text.metrics
        string = text.string
        references = text.references
        accessories = text.accessories
        size = text.size
        prefixes = []
        liveLayout = nil
        if prepareLayout {
            let layout = MarkdownLayout(width: metrics.width)
            layout.storage.setAttributedString(string)
            layout.manager.ensureLayout(for: layout.container)
            prepared = layout
        }
    }

    // Keep only geometry for a return fold. Never pin a second formatted
    // message, a streaming TextKit stack, or an unbounded list of controls.
    func canKeepAlongside(_ other: TimelineText) -> Bool {
        revision == other.revision && metrics.width != other.metrics.width && string === other.string
            && liveLayout == nil && accessories.count <= 32 && other.accessories.count <= 32
    }

    static func markdown(_ item: TimelineItem, metrics: TimelineMetrics) -> (text: NSAttributedString, links: [URL: SentReference]?) {
        SentReference.render(item) { source in
            ChatMarkdown.render(
                source, category: metrics.category, width: metrics.textWidth(user: item.kind == .user),
                streamingID: item.isStreaming ? item.id : nil, interactive: true, previews: metrics.workspacePreviews, sizes: metrics.sizes
            )
        }
    }

    init(item: TimelineItem, metrics: TimelineMetrics, previous: TimelineText? = nil) {
        revision = item.revision
        self.metrics = metrics
        let width = metrics.textWidth(user: item.kind == .user)
        let rendered: NSAttributedString
        switch item.kind {
        case .user, .assistant, .plan, .reasoning:
            (rendered, references) = Self.markdown(item, metrics: metrics)
        default:
            references = nil
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = 3
            if item.kind == .tool { paragraph.minimumLineHeight = metrics.sizes.minimumCodeLineHeight(for: metrics.category) }
            let font = item.kind == .tool
                ? metrics.sizes.codeFont(for: metrics.category, base: 13, style: .footnote)
                : metrics.bodyFont
            rendered = NSAttributedString(string: item.text, attributes: [
                .font: font,
                .foregroundColor: UIColor.label,
                .paragraphStyle: paragraph
            ])
        }
        isLongReply = item.kind == .assistant && rendered.length > 4096
        let reusable = previous?.metrics == metrics ? previous?.liveLayout : nil
        if let previous, previous.string === rendered ||
            (previous.string.length == rendered.length && previous.string.isEqual(to: rendered)) {
            string = previous.string
            if previous.metrics == metrics {
                size = previous.size
                accessories = previous.accessories
                prefixes = previous.extendingPrefixes(to: string.length)
                liveLayout = item.isStreaming ? reusable : nil
                return
            }
        } else {
            string = rendered
        }
        if let previous, previous.metrics == metrics, let length = Self.stablePrefix(previous.string, string) {
            prefixes = previous.extendingPrefixes(to: length)
        } else {
            prefixes = []
        }
        let layout = reusable ?? TextMeasurement(width: width)
        (size, accessories) = layout.measure(string, previous: previous?.string, prefix: prefixes.first?.length)
        if previous == nil, isLongReply {
            prepared = layout.text
            liveLayout = nil
        } else {
            liveLayout = item.isStreaming ? layout : nil
        }
    }

    private func extendingPrefixes(to length: Int) -> [(revision: UInt64, length: Int)] {
        [(revision, length)] + prefixes.prefix(15).map { ($0.revision, min(length, $0.length)) }
    }

    // TextKit gives us the lines in reading order. A jump into a long reply
    // needs only the controls near the destination, including partial lines.
    func accessories(from top: CGFloat, to bottom: CGFloat) -> [MarkdownAccessory: CGRect] {
        guard top < bottom else { return [:] }
        var low = 0
        var high = accessories.count
        while low < high {
            let mid = low + (high - low) / 2
            if accessories[mid].frame.maxY <= top { low = mid + 1 } else { high = mid }
        }
        var result: [MarkdownAccessory: CGRect] = [:]
        for (accessory, line) in accessories[low...] {
            if line.minY >= bottom { break }
            result[accessory] = line
        }
        return result
    }

    // A closing delimiter can restyle earlier text. Compare attributes off
    // the main thread before letting TextKit keep the existing paragraphs.
    private static func stablePrefix(_ old: NSAttributedString, _ next: NSAttributedString) -> Int? {
        if old.length > 0, old.length < next.length, old.isEqual(to: next.keepingPrefix(old.length)) {
            return old.length
        }
        let length = (old.string as NSString).range(of: "\n", options: .backwards).location
        guard length > 0, length <= next.length else { return nil }
        return old.keepingPrefix(length).isEqual(to: next.keepingPrefix(length)) ? length : nil
    }
}

// Only streaming rows retain this private TextKit stack. A cancelled worker may
// finish late, so serialize edits and check which text the stack actually holds.
private final class TextMeasurement {
    private let lock = NSLock()
    let text: MarkdownLayout
    private var measured: NSAttributedString?

    init(width: CGFloat) {
        text = MarkdownLayout(width: width)
    }

    func measure(_ next: NSAttributedString, previous: NSAttributedString?, prefix: Int?) -> (CGSize, [AccessoryLine]) {
        lock.lock()
        defer { lock.unlock() }
        let storage = text.storage, manager = text.manager, container = text.container
        if let prefix, previous === measured {
            let remove = NSRange(location: prefix, length: storage.length - prefix)
            let insert = NSRange(location: prefix, length: next.length - prefix)
            storage.replaceCharacters(in: remove, with: next.attributedSubstring(from: insert))
        } else {
            storage.setAttributedString(next)
        }
        measured = next
        manager.ensureLayout(for: container)
        let bounds = manager.usedRect(for: container)
        let size = CGSize(width: min(container.size.width, ceil(bounds.maxX) + 1), height: ceil(bounds.maxY) + 1)
        // The visible text view can still report the previous line breaks during
        // a fold. Position its buttons from the same layout that sized the row.
        let lines = MarkdownAccessory.collect(in: next).map { accessory in
            let glyph = manager.glyphIndexForCharacter(at: accessory.index)
            return (accessory, manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil))
        }
        return (size, lines)
    }
}
