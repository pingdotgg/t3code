import UIKit

final class SourceKeys: UIScrollView {
    private weak var editor: InlineSourceTextView?
    private let resume: UIButton
    let bottom: NSLayoutConstraint

    init(editor: InlineSourceTextView, container: UIView) {
        self.editor = editor
        var config = UIButton.Configuration.plain()
        config.imagePadding = 8
        resume = UIButton(configuration: config, primaryAction: editor.showKeyboard)
        bottom = editor.bottomAnchor.constraint(equalTo: container.keyboardLayoutGuide.topAnchor)
        super.init(frame: .zero)
        isHidden = true
        backgroundColor = .black
        showsHorizontalScrollIndicator = false
        delaysContentTouches = false
        contentInsetAdjustmentBehavior = .never
        translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(self)
        resume.isHidden = true
        resume.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(resume)

        let row = UIStackView()
        row.distribution = .fillEqually
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        func key(_ label: String, _ value: String, symbol: Bool = true,
                 action: @escaping (InlineSourceTextView) -> Void) {
            var config = UIButton.Configuration.plain()
            config.contentInsets = .zero
            if symbol { config.image = UIImage(systemName: value) }
            else { config.title = value }
            let button = UIButton(configuration: config, primaryAction: UIAction { [weak editor] _ in
                guard let editor, editor.isEditable, editor.isFirstResponder else { return }
                editor.unmarkText()
                action(editor)
            })
            button.accessibilityLabel = label
            button.tintColor = .label
            row.addArrangedSubview(button)
        }
        key(String(localized: "Indent"), "increase.indent") { $0.indentSelection() }
        key(String(localized: "Parentheses"), "()", symbol: false) { $0.wrapSelection("(", ")") }
        key(String(localized: "Square brackets"), "[]", symbol: false) { $0.wrapSelection("[", "]") }
        key(String(localized: "Braces"), "{}", symbol: false) { $0.wrapSelection("{", "}") }
        key(String(localized: "Left"), "arrow.left") { $0.moveCaret(.left) }
        key(String(localized: "Right"), "arrow.right") { $0.moveCaret(.right) }
        key(String(localized: "Hide keyboard"), "keyboard.chevron.compact.down") { $0.resignFirstResponder() }

        let fill = row.widthAnchor.constraint(equalTo: frameLayoutGuide.widthAnchor)
        fill.priority = .defaultHigh
        NSLayoutConstraint.activate([
            topAnchor.constraint(equalTo: editor.bottomAnchor),
            leadingAnchor.constraint(equalTo: editor.leadingAnchor),
            trailingAnchor.constraint(equalTo: editor.trailingAnchor),
            heightAnchor.constraint(equalToConstant: 44),
            resume.topAnchor.constraint(equalTo: topAnchor),
            resume.leadingAnchor.constraint(equalTo: leadingAnchor),
            resume.trailingAnchor.constraint(equalTo: trailingAnchor),
            resume.bottomAnchor.constraint(equalTo: bottomAnchor),
            row.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor),
            row.bottomAnchor.constraint(equalTo: contentLayoutGuide.bottomAnchor),
            row.leadingAnchor.constraint(equalTo: contentLayoutGuide.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: contentLayoutGuide.trailingAnchor),
            row.heightAnchor.constraint(equalTo: frameLayoutGuide.heightAnchor),
            row.widthAnchor.constraint(greaterThanOrEqualToConstant: CGFloat(row.arrangedSubviews.count) * 44),
            fill,
        ])
        for name in [UITextView.textDidBeginEditingNotification, UITextView.textDidEndEditingNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(update), name: name, object: editor)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    @objc func update() {
        guard let container = superview, let editor else { return }
        let keyboard = container.keyboardLayoutGuide.layoutFrame
        // On the cover, the guide can extend below the pane even with the keyboard closed.
        // A hardware keyboard can also leave a short strip above the bottom edge.
        let keyboardVisible = keyboard.height > 100 && keyboard.minY < container.safeAreaLayoutGuide.layoutFrame.maxY
        let typing = editor.isEditable && editor.isFirstResponder && keyboardVisible
        let canResume = editor.isEditable && !editor.isFirstResponder && !keyboardVisible
        if isHidden == typing { isHidden = !typing }
        if resume.isHidden == canResume { resume.isHidden = !canResume }
        let visible = typing || canResume
        var top = keyboard.minY - (visible ? 44 : 0)
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *), visible, window != nil {
            for region in container.reservedRegions(kind: .division) {
                let fold = region.frame
                if fold.width > fold.height, fold.minY < keyboard.minY, fold.maxY > top {
                    top = min(top, fold.minY - 44)
                }
            }
        }
        #endif
        let inset = top - keyboard.minY
        if bottom.constant != inset { bottom.constant = inset }
    }
}

extension InlineSourceTextView {
    var showKeyboard: UIAction {
        UIAction(title: String(localized: "Show keyboard"), image: UIImage(systemName: "keyboard")) { [weak self] _ in
            guard let self, isEditable else { return }
            stopScrollingAndZooming()
            guard becomeFirstResponder() else { return }
            revealInsertionOnLayout()
            scrollRangeToVisible(selectedRange)
        }
    }

    func insertBlock(_ source: String) {
        // A closing Markdown fence consumes the last newline. Keep the next
        // statement on its own line when inserting a block at a line boundary.
        let range = selectedRange
        guard range.length == 0 else { return insertCode(source) }
        let file = textStorage.mutableString
        var start = 0, end = 0, contentsEnd = 0
        file.getLineStart(&start, end: &end, contentsEnd: &contentsEnd, for: range)
        let before = range.location == start && source.last?.isNewline == false
        let after = range.location == contentsEnd && source.first?.isNewline == false
        guard contentsEnd > start, before || after else { return insertCode(source) }
        let separator: String
        if contentsEnd < end {
            separator = file.substring(with: NSRange(contentsEnd..<end))
        } else if start > 0 {
            var previousEnd = 0
            file.getLineStart(nil, end: nil, contentsEnd: &previousEnd, for: NSRange(location: start - 1, length: 1))
            separator = file.substring(with: NSRange(previousEnd..<start))
        } else {
            separator = "\n"
        }
        insertCode(before ? source + separator : separator + source)
    }

    func insertCode(_ value: String) {
        guard let selection = selectedTextRange else { return }
        replace(selection, withText: value)
    }

    func wrapSelection(_ opening: String, _ closing: String) {
        guard let selection = selectedTextRange, let body = text(in: selection) else { return }
        let range = selectedRange
        insertCode(opening + body + closing)
        selectedRange = NSRange(location: range.location + opening.utf16.count, length: range.length)
    }

    func moveCaret(_ direction: UITextLayoutDirection) {
        guard let selection = selectedTextRange else { return }
        let edge = direction == .left ? selection.start : selection.end
        let next = selection.isEmpty ? position(from: edge, in: direction, offset: 1) : edge
        guard let next else { return }
        selectedTextRange = textRange(from: next, to: next)
        scrollRangeToVisible(selectedRange)
    }

    func indentSelection() {
        let source = textStorage.string as NSString
        let sample = source.substring(to: min(4096, source.length))
        let first = sample.split(whereSeparator: \.isNewline).first { $0.first == "\t" || $0.first == " " }
        let indent: String
        if first?.first == "\t" { indent = "\t" }
        else if let first, !first.hasPrefix("    ") { indent = "  " }
        else { indent = "    " }
        guard selectedRange.length > 0 else { insertCode(indent); return }

        let range = source.lineRange(for: selectedRange)
        var block = ""
        var start = range.location
        while start < NSMaxRange(range) {
            let line = source.lineRange(for: NSRange(location: start, length: 0))
            block += indent + source.substring(with: line)
            start = NSMaxRange(line)
        }
        selectedRange = range
        insertCode(block)
        selectedRange = NSRange(location: range.location, length: block.utf16.count)
    }
}
