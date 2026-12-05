import UIKit

// A one-letter query can produce millions of matches. Keep enough positions
// to reach any result with a short scan, even when matches are far apart.
private struct OutputMatches: Sendable {
    let query: TimelineQuery
    let source: String
    var anchors: [(index: Int, range: NSRange)] = []
    var count = 0

    @concurrent static func find(_ query: TimelineQuery, in source: String, from start: Int) async -> (Self, Int) {
        var results = Self(query: query, source: source)
        var first: Int?
        query.visit(in: source) { range in
            if first == nil && range.location >= start { first = results.count }
            let distance = range.location - (results.anchors.last?.range.location ?? 0)
            if results.count.isMultiple(of: 256) || distance >= 16_384 {
                results.anchors.append((results.count, range))
            }
            results.count += 1
            return true
        }
        return (results, first ?? 0)
    }

    subscript(index: Int) -> NSRange {
        let anchor = anchors.last { $0.index <= index }!
        var remaining = index - anchor.index
        var result = anchor.range
        if remaining > 0 {
            query.visit(in: source, from: NSMaxRange(result)) { range in
                result = range
                remaining -= 1
                return remaining > 0
            }
        }
        return result
    }
}

// Keep the field in the same pane as the output when the phone changes displays.
final class ToolFindBar: UIView, UITextFieldDelegate {
    private let text: ToolOutputTextView
    private var method: UITextSearchOptions.WordMatchMethod = .contains
    private var matchCase = false
    private var matches: OutputMatches?
    private var current = 0
    private(set) var searching: Task<Void, Never>?
    private var revealResult = true
    private let field = UISearchTextField()
    private let count = UILabel()
    private let controls = UIStackView()
    private let settings = UIButton(type: .system)
    private let previous = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    var onRead: (() -> Void)?
    var onVisibilityChange: ((Bool) -> Void)?

    init(text: ToolOutputTextView) {
        self.text = text
        super.init(frame: .zero)
        isHidden = true
        field.placeholder = String(localized: "Find")
        field.accessibilityLabel = field.placeholder
        field.accessibilityIdentifier = "output.find"
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.returnKeyType = .done
        field.delegate = self
        field.addTarget(self, action: #selector(queryChanged), for: .editingChanged)
        addSubview(field)

        count.font = .preferredFont(forTextStyle: .footnote)
        count.adjustsFontForContentSizeCategory = true
        count.adjustsFontSizeToFitWidth = true
        count.minimumScaleFactor = 0.65
        count.numberOfLines = 2
        count.textAlignment = .center
        count.accessibilityTraits.insert(.updatesFrequently)
        controls.addArrangedSubview(count)
        addSubview(controls)
        func add(_ button: UIButton, _ icon: String, _ label: String, _ action: Selector? = nil) {
            button.setImage(UIImage(systemName: icon), for: .normal)
            button.accessibilityLabel = label
            if let action { button.addTarget(self, action: action, for: .touchUpInside) }
            controls.addArrangedSubview(button)
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
        }
        add(settings, "line.3.horizontal.decrease", String(localized: "Search options"))
        settings.showsMenuAsPrimaryAction = true
        updateMenu()
        add(previous, "chevron.up", String(localized: "Previous Result"), #selector(back))
        add(nextButton, "chevron.down", String(localized: "Next Result"), #selector(forward))
        add(UIButton(type: .system), "xmark", String(localized: "Close"), #selector(close))
        updateResults()
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit { searching?.cancel() }

    private func updateMenu() {
        let methods: [(UITextSearchOptions.WordMatchMethod, String)] = [
            (.contains, String(localized: "Contains")), (.startsWith, String(localized: "Starts With")),
            (.fullWord, String(localized: "Whole Words"))
        ]
        let choices = methods.map { method, title in
            UIAction(title: title, state: self.method == method ? .on : .off) { [weak self] _ in
                self?.method = method
                self?.updateMenu()
                self?.queryChanged()
            }
        }
        settings.menu = UIMenu(children: [
            UIMenu(options: [.displayInline, .singleSelection], children: choices),
            UIAction(title: String(localized: "Match Case"), state: matchCase ? .on : .off) { [weak self] _ in
                self?.matchCase.toggle()
                self?.updateMenu()
                self?.queryChanged()
            }
        ])
        settings.isSelected = matchCase || method != .contains
    }

    private var rowHeight: CGFloat {
        max(44, field.intrinsicContentSize.height, count.font.lineHeight * (text.parts == nil ? 1 : 2))
    }
    private func stacks(_ width: CGFloat) -> Bool {
        width < 390 || traitCollection.preferredContentSizeCategory.isAccessibilityCategory
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        CGSize(width: size.width, height: rowHeight * (stacks(size.width) ? 2 : 1))
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let stack = stacks(bounds.width)
        let width = stack ? bounds.width : min(bounds.width - 140, 176 + max(72, count.intrinsicContentSize.width + 12))
        field.frame = CGRect(x: 0, y: 0, width: stack ? bounds.width : bounds.width - width, height: rowHeight)
        controls.frame = CGRect(x: bounds.width - width, y: stack ? rowHeight : 0, width: width, height: rowHeight)
    }

    func open() {
        onRead?()
        if isHidden {
            isHidden = false
            onVisibilityChange?(true)
            superview?.setNeedsLayout()
            superview?.layoutIfNeeded()
            queryChanged()
        }
        field.becomeFirstResponder()
        field.selectAll(nil)
    }

    @objc func close() {
        field.resignFirstResponder()
        searching?.cancel()
        searching = nil
        matches = nil
        text.clearHighlight(keepPosition: true)
        isHidden = true
        onVisibilityChange?(false)
        superview?.setNeedsLayout()
    }

    func textFieldDidBeginEditing(_ textField: UITextField) { onRead?() }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField.markedTextRange == nil { textField.resignFirstResponder() }
        return false
    }

    @objc private func queryChanged() { search(keepingPosition: false) }

    func beganReading() { revealResult = false }

    func search(keepingPosition: Bool) {
        guard !isHidden, field.markedTextRange == nil else { return }
        searching?.cancel()
        searching = nil
        matches = nil
        let start = text.searchOffset
        text.clearHighlight(keepPosition: false)
        revealResult = !keepingPosition
        guard let value = field.text, !value.isEmpty else { updateResults(); return }
        let query = TimelineQuery(text: value, options: matchCase ? [] : .caseInsensitive,
                                  matchStart: method != .contains, matchEnd: method == .fullWord)
        let source = text.searchSource
        searching = Task { [weak self] in
            let (results, index) = await OutputMatches.find(query, in: source, from: start)
            guard let self, !Task.isCancelled else { return }
            searching = nil
            matches = results
            current = index
            updateResults()
        }
        updateResults()
    }

    @objc func back() { step(.backward) }
    @objc func forward() { step(.forward) }

    private func step(_ direction: UITextStorageDirection) {
        guard let matches, matches.count > 0, field.markedTextRange == nil else { return }
        onRead?()
        current = (current + (direction == .forward ? 1 : -1) + matches.count) % matches.count
        revealResult = true
        updateResults()
        if UIAccessibility.isVoiceOverRunning { UIAccessibility.post(notification: .announcement, argument: count.text) }
    }

    private func updateResults() {
        let total = matches?.count ?? 0
        previous.isEnabled = total > 0
        nextButton.isEnabled = total > 0
        if searching != nil {
            count.text = "…"
        } else if let matches, total > 0 {
            let result = matches[current]
            text.showMatch(result, follow: revealResult)
            let index = current + 1
            let progress = String(localized: "\(index) of \(total)")
            count.text = text.parts.map { progress + "\n" + $0.title(at: result.location) } ?? progress
        } else {
            count.text = field.hasText ? String(localized: "No matches") : nil
        }
        setNeedsLayout()
    }

    override var keyCommands: [UIKeyCommand]? {
        guard !isHidden, field.markedTextRange == nil else { return nil }
        return [
            UIKeyCommand(input: "\r", modifierFlags: [], action: #selector(forward)),
            UIKeyCommand(input: "\r", modifierFlags: .shift, action: #selector(back)),
            UIKeyCommand(input: "g", modifierFlags: .command, action: #selector(forward)),
            UIKeyCommand(input: "g", modifierFlags: [.command, .shift], action: #selector(back)),
            UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close))
        ]
    }
}
