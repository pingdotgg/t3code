import UIKit

@MainActor
protocol FindText: UITextView {
    var searchSource: String { get }
    var searchOffset: Int { get }
    func showMatch(_ result: NSRange, follow: Bool)
    func clearHighlight(keepPosition: Bool)
}

// A one-letter query can produce millions of matches. Keep enough positions
// to reach any result with a short scan, even when matches are far apart.
private struct TextMatches: Sendable {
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

// Keep the field in the same pane as the text when the phone changes displays.
final class ToolFindBar: UIView, UITextFieldDelegate {
    private let text: any FindText
    private var parts: OutputParts? { (text as? ToolOutputTextView)?.parts }
    private var method: UITextSearchOptions.WordMatchMethod = .contains
    private var matchCase = false
    private var matches: TextMatches?
    private var current = 0
    private(set) var searching: Task<Void, Never>?
    private var revealResult = true
    private var matchVisible = false
    private var needsReveal: Bool { !revealResult && !matchVisible }
    private let field = UISearchTextField()
    private let count = UILabel()
    private let controls = UIStackView()
    private let settings = UIButton(type: .system)
    private let previous = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    private let closeButton = UIButton(type: .system)
    private var replacement: SourceReplacement?
    private var replacingAll: Task<Void, Never>?
    var onRead: (() -> Void)?
    var onVisibilityChange: ((Bool) -> Void)?
    var onReplacementError: ((String) -> Void)?

    init(text: any FindText) {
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
        closeButton.setImage(UIImage(systemName: "xmark"), for: .normal)
        closeButton.accessibilityLabel = String(localized: "Close")
        closeButton.addTarget(self, action: #selector(close), for: .touchUpInside)
        addSubview(closeButton)
        updateResults()
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        searching?.cancel()
        replacingAll?.cancel()
    }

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
        max(44, field.intrinsicContentSize.height, count.font.lineHeight * (parts == nil ? 1 : 2))
    }
    private func stacks(_ width: CGFloat) -> Bool {
        width < 390 || traitCollection.preferredContentSizeCategory.isAccessibilityCategory
    }

    private func inlineReplacement(_ width: CGFloat) -> Bool {
        replacement?.isHidden == false && width >= 630 && !stacks(width)
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        var rows: CGFloat = stacks(size.width) ? 2 : 1
        if replacement?.isHidden == false && !inlineReplacement(size.width) { rows += 1 }
        return CGSize(width: size.width, height: rowHeight * rows)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let stack = stacks(bounds.width)
        let inline = inlineReplacement(bounds.width)
        let available = bounds.width - 44
        let buttons = 132 + max(72, count.intrinsicContentSize.width + 12)
        let width = stack ? available : min(inline ? 218 : available - 140, buttons)
        let space = available - width
        let query = stack ? bounds.width : (inline ? floor(space / 3) : space)
        field.frame = CGRect(x: 0, y: 0, width: query, height: rowHeight)
        controls.frame = CGRect(x: stack ? 0 : query, y: stack ? rowHeight : 0, width: width, height: rowHeight)
        closeButton.frame = CGRect(x: available, y: controls.frame.minY, width: 44, height: rowHeight)
        replacement?.frame = inline
            ? CGRect(x: controls.frame.maxX, y: 0, width: available - controls.frame.maxX, height: rowHeight)
            : CGRect(x: 0, y: controls.frame.maxY, width: bounds.width, height: rowHeight)
    }

    func open(replacing: Bool = false) {
        onRead?()
        if replacing, text.isEditable, replacement == nil {
            let row = SourceReplacement { [weak self] all in self?.replace(all: all) }
            row.field.delegate = self
            row.field.addTarget(self, action: #selector(updateEditing), for: .editingChanged)
            addSubview(row)
            replacement = row
        }
        replacement?.isHidden = !replacing || !text.isEditable
        updateEditing()
        superview?.setNeedsLayout()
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
        guard !isHidden else { return }
        endEditing(true)
        searching?.cancel()
        searching = nil
        replacingAll?.cancel()
        replacingAll = nil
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

    func beganReading() {
        guard !isHidden else { return }
        revealResult = false
        matchVisible = false
        updateButtons()
    }

    func matchVisibilityChanged(_ visible: Bool) {
        guard matchVisible != visible else { return }
        matchVisible = visible
        updateButtons()
    }

    func search(keepingPosition: Bool, from offset: Int? = nil) {
        guard !isHidden else { return }
        searching?.cancel()
        searching = nil
        matches = nil
        let start = offset ?? text.searchOffset
        text.clearHighlight(keepPosition: false)
        let undoing = keepingPosition && revealResult && text.undoManager?.isUndoing == true
        revealResult = !keepingPosition || undoing
        matchVisible = false
        replacingAll?.cancel()
        replacingAll = nil
        guard field.markedTextRange == nil, text.markedTextRange == nil,
              let value = field.text, !value.isEmpty else { updateResults(); return }
        let query = TimelineQuery(text: value, options: matchCase ? [] : .caseInsensitive,
                                  matchStart: method != .contains, matchEnd: method == .fullWord)
        let source = text.searchSource
        searching = Task { [weak self] in
            let (results, index) = await TextMatches.find(query, in: source, from: start)
            guard let self, !Task.isCancelled else { return }
            searching = nil
            matches = results
            current = index
            // Only follow Undo when UIKit selected the restored match. Ordinary
            // typing and Replace All must keep their insertion point.
            if undoing, results.count > 0, results[index] != text.selectedRange { revealResult = false }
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

    @objc func updateEditing() {
        replacingAll?.cancel()
        replacingAll = nil
        updateButtons()
    }

    private func updateButtons() {
        guard let replacement, replacingAll == nil else { return }
        let editable = text.isEditable && field.markedTextRange == nil && text.markedTextRange == nil
        replacement.enable(editable ? matches?.count ?? 0 : 0, showFirst: needsReveal)
    }

    private func replace(all: Bool) {
        guard replacingAll == nil, let replacement, !replacement.isHidden, replacement.field.markedTextRange == nil,
              let matches, matches.count > 0, text.isEditable else { return }
        let value = replacement.field.text ?? ""
        let selected = matches[current]
        if !all {
            // A scroll or Undo can leave the current match outside the pane.
            if needsReveal {
                revealResult = true
                updateResults()
                return
            }
            guard canApply(to: matches.source),
                  let start = text.position(from: text.beginningOfDocument, offset: selected.location),
                  let end = text.position(from: start, offset: selected.length),
                  let range = text.textRange(from: start, to: end) else { return }
            text.replace(range, withText: value)
            search(keepingPosition: false, from: selected.location + value.utf16.count)
            return
        }
        replacement.enable(0, showFirst: false)
        replacingAll = Task { [weak self] in
            let result = await matches.query.replacingAll(in: matches.source, with: value, current: selected)
            guard let self, !Task.isCancelled else { return }
            replacingAll = nil
            updateButtons()
            guard let result else {
                onReplacementError?(String(localized: "This file would exceed the 1 MiB limit."))
                return
            }
            guard canApply(to: matches.source) else { return }
            (text as? InlineSourceTextView)?.replaceDocument(with: result.text, caret: result.position)
        }
    }

    // An edit, Undo or a save can finish while the replacement is being prepared.
    private func canApply(to original: String) -> Bool {
        !isHidden && text.isEditable && text.markedTextRange == nil && field.markedTextRange == nil &&
            replacement?.field.markedTextRange == nil && text.searchSource.utf8.elementsEqual(original.utf8)
    }

    private func updateResults() {
        updateButtons()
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
            count.text = parts.map { progress + "\n" + $0.title(at: result.location) } ?? progress
        } else {
            count.text = field.hasText ? String(localized: "No matches") : nil
        }
        setNeedsLayout()
    }

    override var keyCommands: [UIKeyCommand]? {
        guard !isHidden, field.markedTextRange == nil, replacement?.field.markedTextRange == nil else { return nil }
        return [
            UIKeyCommand(input: "\r", modifierFlags: [], action: #selector(forward)),
            UIKeyCommand(input: "\r", modifierFlags: .shift, action: #selector(back)),
            UIKeyCommand(input: "g", modifierFlags: .command, action: #selector(forward)),
            UIKeyCommand(input: "g", modifierFlags: [.command, .shift], action: #selector(back)),
            UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close))
        ]
    }
}
