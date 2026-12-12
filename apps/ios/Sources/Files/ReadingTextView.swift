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
    // Anchor to a character so lines above the viewport can wrap without moving the reader.
    func preservingReadingPosition(replacingWith replacement: String? = nil, _ update: () -> Void) {
        guard hasText else {
            update()
            return
        }
        let top = contentOffset.y + adjustedContentInset.top
        let start = top > 0 ? closestPosition(to: CGPoint(x: textContainerInset.left, y: top)) : nil
        func relocated(_ range: NSRange) -> NSRange {
            guard let replacement, range.location != NSNotFound else { return range }
            return Self.relocate(range, from: textStorage.mutableString, to: replacement as NSString)
        }
        let anchor = start.map {
            let range = NSRange(location: offset(from: beginningOfDocument, to: $0), length: 0)
            return (character: relocated(range).location, distance: caretRect(for: $0).minY - top)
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
