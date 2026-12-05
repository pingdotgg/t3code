import UIKit

// Moving TextKit's viewport to the end of an 8 MiB log can block input for
// a second. Search the whole file, but lay out only the part being read.
final class OutputParts: UIView {
    let source: NSString
    private let text: ToolOutputTextView
    private var starts = [0]
    private var places: [Int: ToolOutputTextView.Place] = [:]
    private var index = 0
    private var end = 0
    var offset: Int { starts[index] }
    private let label = UILabel()
    private let previous = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)

    init?(_ contents: String, text: ToolOutputTextView) {
        let size = 128 * 1024
        source = contents as NSString
        guard source.length > size else { return nil }
        self.text = text
        super.init(frame: .zero)
        var start = 0
        while source.length - start > size {
            let length = min(size, (source.length - start + 1) / 2)
            let tail = NSRange(location: start + length / 2, length: length - length / 2)
            let newline = source.rangeOfCharacter(from: .newlines, options: .backwards, range: tail)
            let split = newline.location == NSNotFound ? start + length - 1 : newline.location
            start = NSMaxRange(source.rangeOfComposedCharacterSequence(at: split))
            if start < source.length { starts.append(start) }
        }
        label.font = .preferredFont(forTextStyle: .subheadline)
        label.adjustsFontForContentSizeCategory = true
        label.adjustsFontSizeToFitWidth = true
        label.textAlignment = .center
        previous.accessibilityLabel = String(localized: "Previous part")
        previous.setImage(UIImage(systemName: "chevron.backward"), for: .normal)
        previous.addAction(UIAction { [weak self] _ in self?.move(-1) }, for: .touchUpInside)
        nextButton.accessibilityLabel = String(localized: "Next part")
        nextButton.setImage(UIImage(systemName: "chevron.forward"), for: .normal)
        nextButton.addAction(UIAction { [weak self] _ in self?.move(1) }, for: .touchUpInside)
        [previous, label, nextButton].forEach(addSubview)
        load(0)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        CGSize(width: size.width, height: max(44, label.font.lineHeight))
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let rtl = effectiveUserInterfaceLayoutDirection == .rightToLeft
        previous.frame = CGRect(x: rtl ? bounds.width - 44 : 0, y: 0, width: 44, height: bounds.height)
        nextButton.frame = CGRect(x: rtl ? 0 : bounds.width - 44, y: 0, width: 44, height: bounds.height)
        label.frame = bounds.insetBy(dx: 44, dy: 0)
    }

    private func move(_ delta: Int) {
        guard starts.indices.contains(index + delta) else { return }
        text.searchBar?.onRead?()
        let part = index + delta
        let place = places[part]
        load(part, through: starts[part] + (place.map { NSMaxRange($0.range) } ?? 0))
        if let place { text.restore(place) }
    }

    private func load(_ part: Int, through minimum: Int = 0) {
        if end > 0 { places[index] = text.readingPlace }
        index = part
        previous.isEnabled = index > 0
        nextButton.isEnabled = index + 1 < starts.count
        label.text = title(at: offset)
        end = max(minimum, nextButton.isEnabled ? starts[index + 1] : source.length)
        text.stopFollowingMatch()
        text.text = source.substring(with: NSRange(location: offset, length: end - offset))
        text.selectedRange = NSRange(location: 0, length: 0)
        text.contentOffset.y = -text.adjustedContentInset.top
    }

    func contains(_ range: NSRange) -> Bool {
        part(at: range.location) == index && NSMaxRange(range) <= end
    }

    private func part(at location: Int) -> Int {
        starts.lastIndex { $0 <= location } ?? 0
    }

    func title(at location: Int) -> String {
        String(localized: "Part \(part(at: location) + 1) of \(starts.count)")
    }

    func show(_ range: NSRange) -> NSRange {
        // A result can cross the break, including inside a single long line.
        if !contains(range) {
            load(part(at: range.location), through: NSMaxRange(range))
        }
        return NSRange(location: range.location - offset, length: range.length)
    }
}
