import UIKit

final class PlainReadingTextView: AccessibleTextView {
    enum Style { case body, code }
    private let style: Style

    init(_ style: Style) {
        self.style = style
        super.init(frame: .zero, textContainer: nil)
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in self.updateFont() }
        NotificationCenter.default.addObserver(self, selector: #selector(updateFont),
                                               name: ReadingSizes.didChange, object: nil)
        updateFont()
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    @objc private func updateFont() {
        let category = traitCollection.preferredContentSizeCategory
        let sizes = ReadingSizes.current
        let next = style == .code ? sizes.codeFont(for: category, base: 14) : sizes.bodyFont(for: category)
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
