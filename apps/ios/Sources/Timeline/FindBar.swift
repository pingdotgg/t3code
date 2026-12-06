import UIKit

// Keep Find in the pane it searches when the phone changes displays.
class FindBar: UIView, UITextFieldDelegate {
    private var method: UITextSearchOptions.WordMatchMethod = .contains
    private var matchCase = false
    let field = UISearchTextField()
    private let count = UILabel()
    private let controls = UIStackView()
    private let settings = UIButton(type: .system)
    private let previous = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    private let closeButton = UIButton(type: .system)
    var replacement: SourceReplacement?
    var showsPart: Bool { false }
    var onRead: (() -> Void)?
    var onVisibilityChange: ((Bool) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isHidden = true
        field.placeholder = String(localized: "Find")
        field.accessibilityLabel = field.placeholder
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
        showCount(index: 0, total: 0)
    }

    required init?(coder: NSCoder) { fatalError() }

    func searchQuery(options: NSString.CompareOptions = []) -> TimelineQuery? {
        guard field.markedTextRange == nil, let value = field.text, !value.isEmpty else { return nil }
        return TimelineQuery(text: value, options: matchCase ? options : options.union(.caseInsensitive),
                             matchStart: method != .contains, matchEnd: method == .fullWord)
    }

    func setQuery(_ value: String) {
        method = .contains
        matchCase = false
        updateMenu()
        field.text = value
        field.selectAll(nil)
        queryChanged()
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
        max(44, field.intrinsicContentSize.height, count.font.lineHeight * (showsPart ? 2 : 1))
    }
    private func stacks(_ width: CGFloat) -> Bool {
        width < 390 || traitCollection.preferredContentSizeCategory.isAccessibilityCategory
    }

    private func inlineReplacement(_ width: CGFloat) -> Bool {
        replacement?.isHidden == false && width >= 648 && !stacks(width)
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
        // Keep the two text fields still as the result count changes.
        let width = stack ? available : (inline ? 212 : min(available - 140, buttons))
        let space = available - width
        let query = stack ? bounds.width : (inline ? floor(space / 3) : space)
        field.frame = CGRect(x: 0, y: 0, width: query, height: rowHeight)
        controls.frame = CGRect(x: stack ? 0 : query, y: stack ? rowHeight : 0, width: width, height: rowHeight)
        closeButton.frame = CGRect(x: available, y: controls.frame.minY, width: 44, height: rowHeight)
        replacement?.frame = inline
            ? CGRect(x: controls.frame.maxX, y: 0, width: available - controls.frame.maxX, height: rowHeight)
            : CGRect(x: 0, y: controls.frame.maxY, width: bounds.width, height: rowHeight)
        if effectiveUserInterfaceLayoutDirection == .rightToLeft {
            for view in [field, controls, closeButton, replacement].compactMap({ $0 }) {
                view.frame.origin.x = bounds.width - view.frame.maxX
            }
        }
    }

    func show() {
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
        invalidateFoundResults()
        isHidden = true
        onVisibilityChange?(false)
        superview?.setNeedsLayout()
    }

    func textFieldDidBeginEditing(_ textField: UITextField) { onRead?() }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField.markedTextRange == nil { textField.resignFirstResponder() }
        return false
    }

    @objc func queryChanged() {}
    func highlightNextResult(in direction: UITextStorageDirection) {}
    func invalidateFoundResults() {}

    @objc func back() { step(.backward) }
    @objc func forward() { step(.forward) }

    private func step(_ direction: UITextStorageDirection) {
        guard field.markedTextRange == nil else { return }
        highlightNextResult(in: direction)
        if UIAccessibility.isVoiceOverRunning { UIAccessibility.post(notification: .announcement, argument: count.text) }
    }

    func showCount(index: Int, total: Int, part: String? = nil, searching: Bool = false) {
        previous.isEnabled = total > 0
        nextButton.isEnabled = total > 0
        let label: String?
        if searching {
            label = "…"
        } else if total > 0 {
            let progress = String(localized: "\(index) of \(total)")
            label = part.map { progress + "\n" + $0 } ?? progress
        } else {
            label = field.hasText ? String(localized: "No matches") : nil
        }
        guard count.text != label else { return }
        count.numberOfLines = part == nil ? 1 : 2
        count.text = label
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
