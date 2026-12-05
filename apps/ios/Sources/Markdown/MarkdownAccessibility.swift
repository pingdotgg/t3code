import UIKit

// UIKit builds a paragraph element for the entire text view, then compares the
// whole attributed string each time it visits one. Bound that work to the page
// being read. The extra half page lets VoiceOver swipe across either edge.
@MainActor
final class MarkdownAccessibility: NSObject {
    private var page: CGRect?
    private var stops: [ReadingStop] = []

    @objc func invalidate(_ notification: Notification) { page = nil }

    func elements(in view: MarkdownTextView) -> [UIAccessibilityElement] {
        let scroll = view.enclosingScroll
        let visible = scroll.map { view.convert($0.bounds.inset(by: $0.adjustedContentInset), from: $0) }
            ?? CGRect(origin: .zero, size: CGSize(width: view.bounds.width, height: 800))
        // Keep wrapped paragraphs together. Split very long ones at fixed page
        // boundaries so a small scroll cannot shift every subsequent stop.
        let band = max(1, visible.height / 2)
        let top = (floor(visible.minY / band) - 1) * band
        let bottom = (ceil(visible.maxY / band) + 1) * band
        let next = CGRect(x: 0, y: top, width: view.bounds.width, height: bottom - top).intersection(view.bounds)
        if page == next { return stops }
        page = next
        let focused = stops.first(where: \.focused)
        let anchor = focused?.range.location
        let previous = Dictionary(uniqueKeysWithValues: stops.map { ($0.range.location, $0) })
        stops.removeAll(keepingCapacity: true)
        guard !next.isEmpty else { return stops }

        let layout = view.layoutManager
        let storage = view.textStorage
        let glyphs = layout.glyphRange(forBoundingRect: next, in: view.textContainer)
        var pieces: [(range: NSRange, link: URL?)] = []
        var continuation: CGFloat?
        layout.enumerateLineFragments(forGlyphRange: glyphs) { frame, _, _, line, _ in
            let chars = layout.characterRange(forGlyphRange: line, actualGlyphRange: nil)
            guard chars.length > 0 else { return }
            let section = floor(frame.midY / band)
            storage.enumerateAttribute(.link, in: chars) { value, range, _ in
                let url = value as? URL
                if continuation == section, let prior = pieces.last, prior.link == url {
                    pieces[pieces.count - 1].range = NSUnionRange(prior.range, range)
                } else {
                    pieces.append((range, url))
                }
                continuation = nil
            }
            let last = storage.mutableString.character(at: NSMaxRange(chars) - 1)
            if last != 10 && last != 13 && last != 0x2028 && last != 0x2029 { continuation = section }
        }

        for (range, link) in pieces {
            let label = storage.mutableString.substring(with: range).trimmingCharacters(in: .newlines)
            guard !label.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            var frame = layout.boundingRect(forGlyphRange: glyphs, in: view.textContainer).intersection(view.bounds)
            let attributes = storage.attributes(at: range.location, effectiveRange: nil)
            if attributes[.chatAccessory] as? Bool == true {
                frame.size.width = min(frame.width, view.bounds.width - 44 - frame.minX)
            }
            guard !frame.isEmpty else { continue }
            let existing = anchor.map(range.contains) == true ? focused : previous[range.location]
            let stop = existing ?? ReadingStop(accessibilityContainer: view)
            stop.range = range
            stop.link = link
            stop.code = attributes[.chatCodeSurface] != nil
            stop.accessibilityFrameInContainerSpace = frame
            stop.accessibilityTraits = link == nil ? .staticText : .link
            if let level = attributes[.accessibilityTextHeadingLevel] {
                stop.accessibilityTraits.insert(.header)
                stop.accessibilityAttributedLabel = NSAttributedString(string: label, attributes: [.accessibilityTextHeadingLevel: level])
            } else {
                stop.accessibilityLabel = label
            }
            stops.append(stop)
        }
        return stops
    }
}

private extension MarkdownTextView {
    var enclosingScroll: UIScrollView? {
        var ancestor = superview
        while let view = ancestor {
            if let scroll = view as? UIScrollView { return scroll }
            ancestor = view.superview
        }
        return nil
    }
}

private final class ReadingStop: UIAccessibilityElement {
    var range = NSRange()
    var link: URL?
    var code = false
    var focused = false

    private var view: MarkdownTextView? {
        guard let view = accessibilityContainer as? MarkdownTextView,
              NSMaxRange(range) <= view.textStorage.length,
              view.textStorage.mutableString.substring(with: range).trimmingCharacters(in: .newlines) == accessibilityLabel
        else { return nil }
        return view
    }

    override func accessibilityElementDidBecomeFocused() {
        super.accessibilityElementDidBecomeFocused()
        focused = true
        guard let view, let scroll = view.enclosingScroll else { return }
        view.accessibilityBeginReading?()
        let rect = view.convert(accessibilityFrameInContainerSpace, to: scroll)
        let visible = scroll.bounds.inset(by: scroll.adjustedContentInset)
        guard rect.minY < visible.minY || rect.maxY > visible.maxY else { return }
        let before = scroll.contentOffset
        scroll.scrollRectToVisible(rect, animated: false)
        if scroll.contentOffset != before {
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
                    UIPasteboard.general.string = accessibilityLabel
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
