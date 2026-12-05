import UIKit

// Keep the field in the same pane as the output when the phone changes displays.
// UIKit still finds and cycles through matches.
final class ToolFindBar: UIView, UITextFieldDelegate {
    private final class Session: UITextSearchingFindSession {
        init(_ text: UITextView) { super.init(searchableObject: text) }
    }

    private final class Options: UITextSearchOptions {
        var method: WordMatchMethod = .contains
        var matchCase = false
        override var wordMatchMethod: WordMatchMethod { method }
        override var stringCompareOptions: NSString.CompareOptions { matchCase ? [] : .caseInsensitive }
    }

    private let text: UITextView
    private let session: Session
    private let options = Options()
    private let field = UISearchTextField()
    private let count = UILabel()
    private let controls = UIStackView()
    private let settings = UIButton(type: .system)
    private let previous = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    var onRead: (() -> Void)?
    var onVisibilityChange: ((Bool) -> Void)?

    init(text: UITextView) {
        self.text = text
        session = Session(text)
        super.init(frame: .zero)
        isHidden = true
        field.placeholder = String(localized: "Find")
        field.accessibilityLabel = field.placeholder
        field.accessibilityIdentifier = "output.find"
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.returnKeyType = .next
        field.delegate = self
        field.addTarget(self, action: #selector(search), for: .editingChanged)
        addSubview(field)

        count.font = .preferredFont(forTextStyle: .footnote)
        count.adjustsFontForContentSizeCategory = true
        count.adjustsFontSizeToFitWidth = true
        count.minimumScaleFactor = 0.65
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
        updateCount()
    }

    required init?(coder: NSCoder) { fatalError() }

    private func updateMenu() {
        let methods: [(UITextSearchOptions.WordMatchMethod, String)] = [
            (.contains, String(localized: "Contains")), (.startsWith, String(localized: "Starts With")),
            (.fullWord, String(localized: "Whole Words"))
        ]
        let choices = methods.map { method, title in
            UIAction(title: title, state: options.method == method ? .on : .off) { [weak self] _ in
                self?.options.method = method
                self?.updateMenu()
                self?.search()
            }
        }
        settings.menu = UIMenu(children: [
            UIMenu(options: [.displayInline, .singleSelection], children: choices),
            UIAction(title: String(localized: "Match Case"), state: options.matchCase ? .on : .off) { [weak self] _ in
                self?.options.matchCase.toggle()
                self?.updateMenu()
                self?.search()
            }
        ])
        settings.isSelected = options.matchCase || options.method != .contains
    }

    private var rowHeight: CGFloat { max(44, field.intrinsicContentSize.height, count.font.lineHeight) }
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
            search()
        }
        field.becomeFirstResponder()
        field.selectAll(nil)
    }

    @objc func close() {
        field.resignFirstResponder()
        session.invalidateFoundResults()
        text.selectedRange.length = 0
        isHidden = true
        onVisibilityChange?(false)
        superview?.setNeedsLayout()
    }

    func textFieldDidBeginEditing(_ textField: UITextField) { onRead?() }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        forward()
        return false
    }

    @objc func search() {
        guard !isHidden, field.markedTextRange == nil else { return }
        // Include the current match when the user extends the query.
        text.selectedRange.length = 0
        session.invalidateFoundResults()
        if let query = field.text, !query.isEmpty {
            session.performSearch(query: query, options: options)
            if session.resultCount > 0 { session.highlightNextResult(in: .forward) }
        }
        updateCount()
    }

    @objc func back() { step(.backward) }
    @objc func forward() { step(.forward) }

    private func step(_ direction: UITextStorageDirection) {
        guard session.resultCount > 0, field.markedTextRange == nil else { return }
        onRead?()
        session.highlightNextResult(in: direction)
        updateCount()
        if UIAccessibility.isVoiceOverRunning { UIAccessibility.post(notification: .announcement, argument: count.text) }
    }

    private func updateCount() {
        let total = session.resultCount
        previous.isEnabled = total > 0
        nextButton.isEnabled = total > 0
        if total == 0 || session.highlightedResultIndex == NSNotFound {
            count.text = field.hasText ? String(localized: "No matches") : nil
        } else {
            let index = session.highlightedResultIndex + 1
            count.text = String(localized: "\(index) of \(total)")
        }
        setNeedsLayout()
    }

    override var keyCommands: [UIKeyCommand]? {
        guard !isHidden, field.markedTextRange == nil else { return nil }
        return [
            UIKeyCommand(input: "\r", modifierFlags: .shift, action: #selector(back)),
            UIKeyCommand(input: "g", modifierFlags: .command, action: #selector(forward)),
            UIKeyCommand(input: "g", modifierFlags: [.command, .shift], action: #selector(back)),
            UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close))
        ]
    }
}
