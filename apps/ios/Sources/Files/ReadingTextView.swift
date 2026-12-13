import UIKit

// Keep edge swipes available for Back, including when the first column is offscreen.
class CodeColumns: UIScrollView {
    // Minified files and tabs can otherwise create very wide drawing surfaces.
    nonisolated static let maximumWidth: CGFloat = 8_192
    weak var navigation: UINavigationController?

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === panGestureRecognizer, let navigation, navigation.viewControllers.count > 1 {
            let pan = panGestureRecognizer
            let start = pan.location(in: self).x - pan.translation(in: self).x
            let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
            let leading = rtl ? bounds.maxX - start : start - bounds.minX
            let dx = pan.velocity(in: self).x
            if leading <= 32, (rtl ? -dx : dx) > 0 { return false }
        }
        return super.gestureRecognizerShouldBegin(gestureRecognizer)
    }
}

// Let UITextView own vertical movement, keyboard handling and text selection.
// Only its enclosing view moves sideways, so a fold cannot reset TextKit's width.
final class TextColumns: CodeColumns {
    private let minimum: NSLayoutConstraint

    init(_ text: UITextView) {
        minimum = text.widthAnchor.constraint(greaterThanOrEqualToConstant: 0)
        super.init(frame: .zero)
        scrollsToTop = false
        delaysContentTouches = false
        contentInsetAdjustmentBehavior = .never
        translatesAutoresizingMaskIntoConstraints = false
        text.translatesAutoresizingMaskIntoConstraints = false
        addSubview(text)
        let fit = text.widthAnchor.constraint(equalTo: frameLayoutGuide.widthAnchor)
        fit.priority = .defaultHigh
        NSLayoutConstraint.activate([
            text.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
            text.bottomAnchor.constraint(equalTo: contentLayoutGuide.bottomAnchor),
            text.heightAnchor.constraint(equalTo: frameLayoutGuide.heightAnchor),
            text.leadingAnchor.constraint(equalTo: contentLayoutGuide.leadingAnchor),
            text.trailingAnchor.constraint(equalTo: contentLayoutGuide.trailingAnchor),
            text.widthAnchor.constraint(greaterThanOrEqualTo: frameLayoutGuide.widthAnchor),
            minimum, fit,
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func fit(_ code: CGFloat, margins: CGFloat) {
        let width = code == 0 ? 0 : code + margins
        guard width != minimum.constant else { return }
        minimum.constant = width
        superview?.layoutIfNeeded()
        if width == 0 { contentOffset = .zero }
    }

    func reveal(_ rect: CGRect, gutter: CGFloat = 0) {
        guard !isTracking, !isDecelerating, bounds.width > gutter, bounds.width < contentSize.width else { return }
        let x: CGFloat
        if rect.minX < bounds.minX + gutter + 4 { x = rect.minX - gutter - 12 }
        else if rect.maxX > bounds.maxX - 4 { x = rect.maxX - bounds.width + 12 }
        else { return }
        let offset = max(0, min(contentSize.width - bounds.width, x))
        if abs(contentOffset.x - offset) > 0.5 { contentOffset.x = offset }
    }

    // Estimate monospaced cells without asking TextKit to lay out the entire file.
    // Reserve two cells for characters such as CJK ideographs and emoji.
    @concurrent static func codeWidth(_ source: String, font: UIFont) async -> CGFloat {
        let column = ("0" as NSString).size(withAttributes: [.font: font]).width
        let limit = Int(CodeColumns.maximumWidth / column)
        var longest = 0, current = 0
        for byte in source.utf8 {
            switch byte {
            case 10, 13: longest = max(longest, current); current = 0
            case 9: current += 4 - current % 4
            case 128...191: continue
            case 224...255: current += 2
            default: current += 1
            }
            if current >= limit { return CodeColumns.maximumWidth }
        }
        return ceil(CGFloat(max(longest, current) + 1) * column)
    }
}

final class PlainReadingTextView: UITextView {
    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont),
                                               name: ReadingSizes.didChange, object: nil)
        updateFont()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    @objc private func updateFont() {
        let next = ReadingSizes.current.bodyFont(for: traitCollection.preferredContentSizeCategory)
        guard next != font else { return }
        preservingReadingPosition { font = next }
    }
}

extension UITextView {
    // At the end of a swipe TextKit can still have the previous page laid out.
    // A hit test then returns the end of the document, many screens away.
    var topReadingPosition: (position: UITextPosition, distance: CGFloat)? {
        layoutIfNeeded()
        return visibleReadingPosition
    }

    var visibleReadingPosition: (position: UITextPosition, distance: CGFloat)? {
        let top = bounds.minY + adjustedContentInset.top
        guard let start = closestPosition(to: CGPoint(x: textContainerInset.left, y: top)) else { return nil }
        let rect = caretRect(for: start)
        let distance = rect.minY - top
        guard abs(distance) <= max(bounds.height, rect.height + textContainerInset.top) else { return nil }
        return (start, distance)
    }

    // Anchor to a character so lines above the viewport can wrap without moving the reader.
    func preservingReadingPosition(replacingWith replacement: String? = nil, _ update: () -> Void) {
        guard hasText else {
            update()
            return
        }
        let start = contentOffset.y + adjustedContentInset.top > 0 ? topReadingPosition : nil
        let top = contentOffset.y + adjustedContentInset.top
        func relocated(_ range: NSRange) -> NSRange {
            guard let replacement, range.location != NSNotFound else { return range }
            return Self.relocate(range, from: textStorage.mutableString, to: replacement as NSString)
        }
        let anchor = start.map {
            let range = NSRange(location: offset(from: beginningOfDocument, to: $0.position), length: 0)
            return (character: relocated(range).location, distance: $0.distance)
        }
        let selection = relocated(selectedRange)
        update()
        if selection != selectedRange, NSMaxRange(selection) <= textStorage.length { selectedRange = selection }
        layoutIfNeeded()
        var y = top
        if let anchor, let position = position(from: beginningOfDocument, offset: anchor.character) {
            y = caretRect(for: position).minY - anchor.distance
        }
        let minimum = -adjustedContentInset.top
        let maximum = contentSize.height - bounds.height + adjustedContentInset.bottom
        contentOffset.y = max(minimum, min(y + minimum, maximum))
    }

    // A host edit above the viewport shifts both the first visible line and any selection.
    // Only follow an exact, unambiguous passage. Never select unrelated replacement text.
    private static func relocate(_ range: NSRange, from old: NSString, to new: NSString) -> NSRange {
        guard range.location > 0 || range.length > 0, NSMaxRange(range) <= old.length else { return range }
        let start = max(0, range.location - 48)
        let end = min(old.length, NSMaxRange(range) + 80)
        let context = old.rangeOfComposedCharacterSequences(for: NSRange(start..<end))
        let sample = old.substring(with: context)
        let match = new.range(of: sample, options: .literal)
        if match.location != NSNotFound, match == new.range(of: sample, options: [.backwards, .literal]) {
            return NSRange(location: match.location + range.location - context.location, length: range.length)
        }
        let offset = range.location < new.length ? new.rangeOfComposedCharacterSequence(at: range.location).location : new.length
        if offset == range.location, NSMaxRange(range) <= new.length,
           new.compare(old.substring(with: range), options: .literal, range: range) == .orderedSame { return range }
        return NSRange(location: offset, length: 0)
    }
}
