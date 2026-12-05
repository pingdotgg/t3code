import UIKit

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
    func preservingReadingPosition(_ update: () -> Void) {
        guard hasText else {
            update()
            return
        }
        let top = contentOffset.y + adjustedContentInset.top
        let start = top > 0 ? closestPosition(to: CGPoint(x: textContainerInset.left, y: top)) : nil
        let anchor = start.map {
            (character: offset(from: beginningOfDocument, to: $0), distance: caretRect(for: $0).minY - top)
        }
        let selection = selectedRange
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
}
