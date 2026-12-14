import UIKit

class AccessibleTextView: UITextView {
    var readingScroll: UIScrollView? { self }
    var accessibilityOpenURL: ((URL) -> Void)?
    var accessibilityFileContext: ((WorkspaceLink) -> String?)?
    var accessibilityBeginReading: (() -> Void)?
    private let reading = ReadingWindow()

    func invalidateReadingWindow() { reading.invalidate() }

    // A file can switch to editing in place. UIKit owns the editable field and its caret.
    var usesReadingWindow: Bool {
        !isEditable && (textStorage.length > 4096 || bounds.height > 2048)
    }

    override var isAccessibilityElement: Bool {
        get { usesReadingWindow ? false : super.isAccessibilityElement }
        set { super.isAccessibilityElement = newValue }
    }

    override var accessibilityElements: [Any]? {
        get { usesReadingWindow ? reading.elements(in: self) : super.accessibilityElements }
        set { super.accessibilityElements = newValue }
    }

    override var accessibilityValue: String? {
        get { usesReadingWindow ? nil : super.accessibilityValue }
        set { super.accessibilityValue = newValue }
    }

    override var accessibilityAttributedValue: NSAttributedString? {
        get { usesReadingWindow ? nil : super.accessibilityAttributedValue }
        set { super.accessibilityAttributedValue = newValue }
    }

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        NotificationCenter.default.addObserver(reading, selector: #selector(ReadingWindow.invalidate),
                                               name: NSTextStorage.didProcessEditingNotification, object: textStorage)
    }

    required init?(coder: NSCoder) { fatalError() }
}

// UIKit builds a paragraph element for the entire text view, then compares the
// whole attributed string each time it visits one. Bound that work to the page
// being read. Leave extra lines on both sides for VoiceOver to cross either edge.
@MainActor
private final class ReadingWindow: NSObject {
    private var page: CGRect?
    private var stops: [ReadingStop] = []

    @objc func invalidate(_ notification: Notification? = nil) { page = nil }

    func elements(in view: AccessibleTextView) -> [UIAccessibilityElement] {
        let scroll = view.readingScroll
        let visible = scroll.map { view.convert($0.bounds.inset(by: $0.adjustedContentInset), from: $0) }
            ?? CGRect(origin: .zero, size: CGSize(width: view.bounds.width, height: 800))
        // Keep wrapped paragraphs together. Split very long ones at fixed page
        // boundaries so a small scroll cannot shift every subsequent stop.
        let band = max(1, visible.height / 2)
        // Dense command logs can have 50 separate stops per screen. Keep line
        // navigation without asking UIKit to visit two more screens of stops.
        let margin = view is ToolOutputTextView ? min(band, max(48, (view.font?.lineHeight ?? 18) * 3)) : band
        let top = (floor(visible.minY / margin) - 1) * margin
        let bottom = (ceil(visible.maxY / margin) + 1) * margin
        let extent = scroll === view ? CGRect(origin: .zero, size: view.contentSize) : view.bounds
        let next = CGRect(x: 0, y: top, width: view.bounds.width, height: bottom - top).intersection(extent)
        if page == next { return stops }
        page = next
        let focused = stops.first(where: \.focused)
        let anchor = focused?.range.location
        let previous = Dictionary(uniqueKeysWithValues: stops.map { ($0.range.location, $0) })
        stops.removeAll(keepingCapacity: true)
        guard !next.isEmpty else { return stops }

        let storage = view.textStorage
        var pieces: [(range: NSRange, link: URL?, frame: CGRect)] = []
        var continuation: CGFloat?
        enumerateLines(in: view, rect: next) { frame, chars in
            guard chars.length > 0 else { return }
            let section = floor(frame.midY / band)
            storage.enumerateAttribute(.link, in: chars) { value, range, _ in
                let url = value as? URL
                if continuation == section, let prior = pieces.last, prior.link == url, NSMaxRange(prior.range) == range.location {
                    pieces[pieces.count - 1] = (NSUnionRange(prior.range, range), url, prior.frame.union(frame))
                } else {
                    pieces.append((range, url, frame))
                }
                continuation = nil
            }
            let last = storage.mutableString.character(at: NSMaxRange(chars) - 1)
            if last != 10 && last != 13 && last != 0x2028 && last != 0x2029 { continuation = section }
        }

        // A request during the resize can precede layout of the new viewport.
        if pieces.isEmpty { page = nil }
        for (range, link, lines) in pieces {
            let label = storage.mutableString.substring(with: range).trimmingCharacters(in: .newlines)
            guard !label.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
            var frame = lines
            if view.textLayoutManager == nil {
                let layout = view.layoutManager
                let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
                let inset = view.textContainerInset
                frame = layout.boundingRect(forGlyphRange: glyphs, in: view.textContainer)
                    .offsetBy(dx: inset.left, dy: inset.top).intersection(extent)
            }
            let attributes = storage.attributes(at: range.location, effectiveRange: nil)
            if attributes[.chatAccessory] as? Bool == true {
                frame.size.width = min(frame.width, view.bounds.width - 44 - frame.minX)
            }
            guard !frame.isEmpty else { continue }
            let existing = anchor.map(range.contains) == true ? focused : previous[range.location]
            // An activation already in flight must not follow a replacement URL.
            let stop = if let existing, existing.link == link { existing } else { ReadingStop(accessibilityContainer: view) }
            stop.range = range
            stop.text = label
            stop.link = link
            stop.code = attributes[.chatCodeSurface] != nil
            stop.leading = stops.isEmpty && range.location > 0 && view.textLayoutManager != nil
            stop.accessibilityFrameInContainerSpace = frame
            stop.accessibilityTraits = link == nil ? .staticText : .link
            let spoken: String
            if let link, link.scheme == "t3-file" || link.scheme == "file" {
                if let number = WorkspaceLink(link).line {
                    let line = String(localized: "Line \(number)")
                    let named = label.range(of: line, options: [.anchored, .backwards, .caseInsensitive]) != nil
                    spoken = named || label.hasSuffix(":\(number)") || label.hasSuffix("#L\(number)")
                        ? label : "\(label), \(line)"
                } else { spoken = label }
            } else { spoken = label }
            if let level = attributes[.accessibilityTextHeadingLevel] {
                stop.accessibilityTraits.insert(.header)
                stop.accessibilityAttributedLabel = NSAttributedString(string: spoken, attributes: [.accessibilityTextHeadingLevel: level])
            } else {
                stop.accessibilityLabel = spoken
            }
            stops.append(stop)
        }
        return stops
    }

    private func enumerateLines(in view: UITextView, rect: CGRect, visit: @escaping (CGRect, NSRange) -> Void) {
        // The transcript supplies its own glyph layout. Asking a tool sheet for
        // that layout would permanently switch it out of TextKit 2.
        let inset = view.textContainerInset
        let region = rect.offsetBy(dx: -inset.left, dy: -inset.top)
        guard let layout = view.textLayoutManager, let content = layout.textContentManager else {
            let layout = view.layoutManager
            let glyphs = layout.glyphRange(forBoundingRect: region, in: view.textContainer)
            layout.enumerateLineFragments(forGlyphRange: glyphs) { frame, _, _, line, _ in
                visit(frame.offsetBy(dx: inset.left, dy: inset.top),
                      layout.characterRange(forGlyphRange: line, actualGlyphRange: nil))
            }
            return
        }

        let viewport = layout.textViewportLayoutController
        let first: any NSTextLocation
        if viewport.viewportBounds.intersects(region), let start = viewport.viewportRange?.location {
            // Laying out a rectangle above the viewport after a width change can
            // move visible fragments without moving the text drawn by UIKit.
            var leading = start
            layout.enumerateTextLayoutFragments(from: start, options: .reverse) { fragment in
                guard fragment.state == .layoutAvailable else { return false }
                leading = fragment.rangeInElement.location
                return fragment.layoutFragmentFrame.minY > region.minY
            }
            first = leading
        } else {
            layout.ensureLayout(for: region)
            let point = CGPoint(x: view.textContainer.lineFragmentPadding, y: max(0, region.minY))
            guard let fragment = layout.textLayoutFragment(for: point) else { return }
            first = fragment.rangeInElement.location
        }
        layout.enumerateTextLayoutFragments(from: first, options: .ensuresLayout) { fragment in
            let origin = fragment.layoutFragmentFrame.origin
            guard origin.y < region.maxY else { return false }
            let start = content.offset(from: content.documentRange.location, to: fragment.rangeInElement.location)
            // One paragraph of minified output can wrap over thousands of lines.
            let lines = fragment.textLineFragments
            var low = 0
            var high = lines.count
            while low < high {
                let mid = (low + high) / 2
                if lines[mid].typographicBounds.maxY <= region.minY - origin.y { low = mid + 1 }
                else { high = mid }
            }
            for line in lines[low...] {
                let frame = line.typographicBounds.offsetBy(dx: origin.x + inset.left, dy: origin.y + inset.top)
                if frame.minY >= rect.maxY { break }
                if frame.intersects(rect) {
                    visit(frame, NSRange(location: start + line.characterRange.location, length: line.characterRange.length))
                }
            }
            return true
        }
    }
}

private final class ReadingStop: UIAccessibilityElement {
    var range = NSRange()
    var text = ""
    var link: URL?
    var code = false
    var leading = false
    var focused = false

    private var view: AccessibleTextView? {
        guard let view = accessibilityContainer as? AccessibleTextView, view.usesReadingWindow,
              NSMaxRange(range) <= view.textStorage.length,
              view.textStorage.mutableString.substring(with: range).trimmingCharacters(in: .newlines) == text
        else { return nil }
        return view
    }

    // Other replies can scroll in and out while this element keeps focus.
    override var accessibilityValue: String? {
        get {
            guard let link, link.scheme == "t3-file" || link.scheme == "file" else { return nil }
            return view?.accessibilityFileContext?(WorkspaceLink(link))
        }
        set { super.accessibilityValue = newValue }
    }

    override func accessibilityElementDidBecomeFocused() {
        super.accessibilityElementDidBecomeFocused()
        focused = true
        guard let view, let scroll = view.readingScroll else { return }
        view.accessibilityBeginReading?()
        var rect = view.convert(accessibilityFrameInContainerSpace, to: scroll)
        let visible = scroll.bounds.inset(by: scroll.adjustedContentInset)
        // A newly wrapped file may have no laid-out paragraph above this one.
        // Bring the preceding lines into view when focus reaches the edge.
        if leading {
            let padding = min(visible.height / 4, max(0, visible.height - rect.height))
            rect.origin.y -= padding
            rect.size.height += padding
        }
        guard rect.minY < visible.minY || rect.maxY > visible.maxY else { return }
        let before = scroll.contentOffset
        scroll.scrollRectToVisible(rect, animated: false)
        if scroll.contentOffset != before {
            if leading { view.invalidateReadingWindow() }
            UIAccessibility.post(notification: .layoutChanged, argument: self)
        }
    }

    override func accessibilityElementDidLoseFocus() {
        focused = false
        super.accessibilityElementDidLoseFocus()
    }

    override func accessibilityActivate() -> Bool {
        guard let link, let view, let open = view.accessibilityOpenURL,
              view.textStorage.attribute(.link, at: range.location, effectiveRange: nil) as? URL == link else { return false }
        open(link)
        return true
    }

    override var accessibilityCustomActions: [UIAccessibilityCustomAction]? {
        get {
            var actions = [
                UIAccessibilityCustomAction(name: String(localized: "Copy")) { [weak self] _ in
                    guard let self, view != nil else { return false }
                    UIPasteboard.general.string = text
                    return true
                },
                UIAccessibilityCustomAction(name: String(localized: "Select text")) { [weak self] _ in
                    guard let self, let view, view.becomeFirstResponder() else { return false }
                    view.selectedRange = range
                    let menu = view.interactions.compactMap { $0 as? UIEditMenuInteraction }.first
                    let rect = accessibilityFrameInContainerSpace
                    menu?.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: CGPoint(x: rect.midX, y: rect.midY)))
                    return true
                }
            ]
            if let view = view as? MarkdownTextView {
                actions += view.commandActions(in: range)
            }
            if code {
                actions.append(UIAccessibilityCustomAction(name: String(localized: "Copy code")) { [weak self] _ in
                    self?.copyCode(markdown: false) ?? false
                })
                actions.append(UIAccessibilityCustomAction(name: String(localized: "Copy as Markdown")) { [weak self] _ in
                    self?.copyCode(markdown: true) ?? false
                })
            }
            return actions
        }
        set { super.accessibilityCustomActions = newValue }
    }

    private func copyCode(markdown: Bool) -> Bool {
        guard let view, let block = MarkdownCodeBlock(view.textStorage, at: range.location) else { return false }
        UIPasteboard.general.string = markdown ? block.markdown : block.source
        return true
    }
}
