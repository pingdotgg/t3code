import UIKit

final class InlineSourceTextView: UITextView {
    private var lineStarts: [Int] = []
    private var labels: [UILabel] = []
    private var numberFont = UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)

    init() {
        // UITextView's class factory can bypass Swift subclass initialization.
        super.init(frame: .zero, textContainer: nil)
        backgroundColor = .black
        textColor = .label
        textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        keyboardDismissMode = .interactive
        isFindInteractionEnabled = true
        accessibilityIdentifier = "file.contents"
        autocapitalizationType = .none
        autocorrectionType = .no
        spellCheckingType = .no
        smartDashesType = .no
        smartQuotesType = .no
        smartInsertDeleteType = .no
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    // If the reader scrolled away from an empty caret, start editing where they are reading.
    var editingSelection: NSRange {
        guard selectedRange.length == 0,
              let caret = selectedTextRange?.start, !bounds.intersects(caretRect(for: caret)),
              let visible = closestPosition(to: CGPoint(x: textContainerInset.left, y: bounds.minY + 12)) else {
            return selectedRange
        }
        return NSRange(location: offset(from: beginningOfDocument, to: visible), length: 0)
    }

    // Replacing attributedText resets the insertion point and UIKit's typing undo group.
    // Change only the runs whose style changed, outside the user's undo history.
    func applyCodeStyle(_ styled: NSAttributedString) {
        guard markedTextRange == nil, styled.string.utf8.elementsEqual(text.utf8) else { return }
        let undo = undoManager
        undo?.disableUndoRegistration()
        defer { undo?.enableUndoRegistration() }
        let storage = textStorage
        storage.beginEditing()
        styled.enumerateAttributes(in: NSRange(location: 0, length: styled.length)) { attributes, range, _ in
            var current = NSRange()
            let old = storage.attributes(at: range.location, effectiveRange: &current)
            if NSMaxRange(current) < NSMaxRange(range) || !(old as NSDictionary).isEqual(to: attributes) {
                storage.setAttributes(attributes, range: range)
            }
        }
        storage.endEditing()
    }

    nonisolated static func lines(in source: String) -> [Int] {
        let value = source as NSString
        var result = [0]
        var start = 0
        while start < value.length {
            var end = 0, contentEnd = 0
            value.getLineStart(nil, end: &end, contentsEnd: &contentEnd, for: NSRange(location: start, length: 0))
            if end > contentEnd { result.append(end) }
            start = end
        }
        return result
    }

    func showLines(_ starts: [Int], font: UIFont) {
        lineStarts = starts
        numberFont = .monospacedDigitSystemFont(ofSize: max(11, font.pointSize - 2), weight: .regular)
        let digits = max(2, String(starts.count).count)
        let width = ceil(("0" as NSString).size(withAttributes: [.font: numberFont]).width) * CGFloat(digits)
        let inset = starts.isEmpty ? 12 : width + 16
        if textContainerInset.left != inset { textContainerInset.left = inset }
        setNeedsLayout()
    }

    // Ask TextKit for the first caret on each visible logical line. A wrapped
    // line gets one number, even when its first fragment has scrolled away.
    override func layoutSubviews() {
        super.layoutSubviews()
        var used = 0
        defer { for label in labels.dropFirst(used) { label.isHidden = true } }
        guard !lineStarts.isEmpty, bounds.height > 0, bounds.width > 0 else { return }
        var index = 0
        if bounds.minY > textContainerInset.top,
           let first = closestPosition(to: CGPoint(x: textContainerInset.left + 5, y: bounds.minY)) {
            let start = offset(from: beginningOfDocument, to: first)
            var end = lineStarts.count
            while index < end {
                let middle = (index + end) / 2
                if lineStarts[middle] <= start { index = middle + 1 }
                else { end = middle }
            }
        }
        for i in max(0, index - 1)..<lineStarts.count {
            // Offsets can still describe the previous edit while highlighting runs.
            guard lineStarts[i] <= textStorage.length,
                  let position = position(from: beginningOfDocument, offset: lineStarts[i]) else { break }
            let rect = caretRect(for: position)
            guard rect.height > 0, rect.minY <= bounds.maxY else { break }
            guard rect.maxY >= bounds.minY else { continue }
            if used == labels.count {
                let label = UILabel()
                label.isAccessibilityElement = false
                label.isUserInteractionEnabled = false
                label.textColor = .secondaryLabel
                label.textAlignment = .right
                labels.append(label)
                addSubview(label)
            }
            let label = labels[used]
            label.isHidden = false
            if label.font != numberFont { label.font = numberFont }
            let value = String(i + 1)
            if label.text != value { label.text = value }
            label.frame = CGRect(x: 0, y: rect.midY - numberFont.lineHeight / 2,
                                 width: textContainerInset.left - 6, height: numberFont.lineHeight)
            used += 1
        }
    }
}
