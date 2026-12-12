import UIKit

// Keep Find in the pane it searches when the phone changes displays.
class FindBar: UIView, UITextFieldDelegate {
    private var method: UITextSearchOptions.WordMatchMethod = .contains
    private var matchCase = false
    let field = UISearchTextField()
    private var queryWidth: CGFloat = 0
    private let expand = UIButton(type: .system)
    private let count = UILabel()
    private let controls = UIStackView()
    private let settings = UIButton(type: .system)
    private let previous = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    private let closeButton = UIButton(type: .system)
    var replacement: SourceReplacement?
    private var replacing: Bool { replacement?.isHidden == false }
    private var previewTitle: String {
        replacing ? String(localized: "Show search and replacement") : String(localized: "Show search text")
    }
    var showsPart: Bool { false }
    var onVisibilityChange: ((Bool) -> Void)?
    var onReveal: (() -> Void)?

    static func configure(_ field: UITextField, placeholder: String) {
        field.textColor = .appText
        field.backgroundColor = .appPanel
        field.attributedPlaceholder = NSAttributedString(
            string: placeholder, attributes: [.foregroundColor: UIColor.appText.withAlphaComponent(0.72)])
        field.accessibilityLabel = placeholder
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.smartInsertDeleteType = .no
        field.returnKeyType = .done
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isHidden = true
        Self.configure(field, placeholder: String(localized: "Find"))
        field.delegate = self
        field.addTarget(self, action: #selector(editedQuery), for: .editingChanged)
        addSubview(field)
        expand.setImage(UIImage(systemName: "arrow.up.left.and.arrow.down.right"), for: .normal)
        expand.addTarget(self, action: #selector(showSearchText(_:)), for: .touchUpInside)
        addSubview(expand)
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (bar: FindBar, _) in
            bar.measureQuery()
        }

        // Keep a two-line result count from pushing the match under the keyboard.
        count.maximumContentSizeCategory = .accessibilityMedium
        count.isUserInteractionEnabled = true
        count.showsLargeContentViewer = true
        count.addInteraction(UILargeContentViewerInteraction())
        count.font = .preferredFont(forTextStyle: .footnote)
        count.adjustsFontForContentSizeCategory = true
        count.adjustsFontSizeToFitWidth = true
        count.minimumScaleFactor = 0.65
        count.textAlignment = .center
        count.accessibilityTraits.insert(.updatesFrequently)
        controls.addArrangedSubview(count)
        addSubview(controls)
        func add(_ button: UIButton, _ icon: String, _ label: String, _ action: Selector? = nil) {
            button.setImage(UIImage.workspaceIcon(icon), for: .normal)
            button.accessibilityLabel = label
            if let action { button.addTarget(self, action: action, for: .touchUpInside) }
            controls.addArrangedSubview(button)
            button.widthAnchor.constraint(equalToConstant: 44).isActive = true
        }
        add(settings, "t3-list-filter", String(localized: "Search options"))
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

    struct Input {
        let text: String
        let method: UITextSearchOptions.WordMatchMethod
        let matchCase: Bool
    }

    var input: Input { Input(text: field.text ?? "", method: method, matchCase: matchCase) }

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
        if field.isFirstResponder { field.selectAll(nil) }
        editedQuery()
    }

    @objc private func editedQuery() {
        if !replacing { measureQuery() }
        queryChanged()
    }

    private func measureQuery() {
        let text = (field.text ?? "") as NSString
        let font = field.font ?? .preferredFont(forTextStyle: .body)
        // Leave space for both native icons even when the clear button is hidden.
        queryWidth = text.length > 2048 ? .greatestFiniteMagnitude
            : ceil(text.size(withAttributes: [.font: font]).width) + 84
        setNeedsLayout()
        superview?.setNeedsLayout()
    }

    @objc private func showSearchText(_ sender: UIButton) {
        var owner: UIResponder? = next
        while let current = owner, !(current is UIViewController) { owner = current.next }
        guard let page = owner as? UIViewController, page.presentedViewController == nil else { return }
        var title = field.text ?? ""
        if let replacement, replacing {
            let value = replacement.field.text ?? ""
            title = String(localized: "Find") + "\n" + title.debugDescription + "\n\n"
                + String(localized: "Replacement") + "\n" + value.debugDescription
        }
        let sheet = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
        sheet.addAction(UIAlertAction(title: String(localized: "Close"), style: .default))
        sheet.popoverPresentationController?.sourceView = sender
        sheet.popoverPresentationController?.sourceRect = sender.bounds
        page.present(sheet, animated: true)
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
        var items: [UIMenuElement] = [
            UIMenu(options: [.displayInline, .singleSelection], children: choices),
            UIAction(title: String(localized: "Match Case"), state: matchCase ? .on : .off) { [weak self] _ in
                self?.matchCase.toggle()
                self?.updateMenu()
                self?.queryChanged()
            }
        ]
        expand.accessibilityLabel = previewTitle
        if replacing {
            items.append(UIAction(title: previewTitle, image: expand.image(for: .normal)) { [weak self] _ in
                guard let self else { return }
                showSearchText(settings)
            })
        }
        settings.menu = UIMenu(children: items)
        settings.isSelected = matchCase || method != .contains
    }

    private var controlsHeight: CGFloat {
        max(44, ceil(count.font.lineHeight * (showsPart ? 2 : 1)))
    }

    // Keep Replace in place while typing in either field. Both values are in Search options.
    private func layout(for width: CGFloat) -> (stack: Bool, inline: Bool, query: CGFloat, controlsEnd: CGFloat, fieldRows: CGFloat) {
        let large = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
        let buttons: CGFloat = showsPart ? 236 : 208
        let space = width - 44 - buttons
        let compact = floor(space * 0.4)
        let inline = replacing && !large && compact >= 160 && space - compact >= (replacement?.minimumWidth ?? 0)
        let stack = width < 390 || large || (!replacing && queryWidth > space)
        let query = inline ? compact : space
        return (stack, inline, stack ? width : query, query + buttons, replacing && !inline ? 2 : 1)
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        let layout = layout(for: size.width)
        let controls = layout.stack ? controlsHeight : 0
        let row = max(44, field.intrinsicContentSize.height, layout.stack ? 0 : controlsHeight)
        // Leave room for the match even in a short approval sheet at large text sizes.
        let minimum = max(44, ceil(field.font?.lineHeight ?? 0))
        let height = min(row * layout.fieldRows + controls, max(minimum * layout.fieldRows + controls, size.height - 64))
        return CGSize(width: size.width, height: height)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0 else { return }
        let layout = layout(for: bounds.width)
        let rowHeight = max(44, (bounds.height - (layout.stack ? controlsHeight : 0)) / layout.fieldRows)
        let buttons = layout.stack ? controlsHeight : rowHeight
        let available = bounds.width - 44
        let y = layout.stack ? rowHeight : 0
        expand.isHidden = !layout.stack || (!replacing && queryWidth <= layout.query)
        expand.frame = CGRect(x: 0, y: y, width: 44, height: buttons)
        let start = layout.stack ? (expand.isHidden ? 0 : expand.frame.maxX) : layout.query
        field.frame = CGRect(x: 0, y: 0, width: layout.query, height: rowHeight)
        controls.frame = CGRect(x: start, y: y, width: layout.controlsEnd - start, height: buttons)
        closeButton.frame = CGRect(x: available, y: controls.frame.minY, width: 44, height: buttons)
        replacement?.frame = layout.inline
            ? CGRect(x: controls.frame.maxX, y: y, width: available - controls.frame.maxX, height: rowHeight)
            : CGRect(x: 0, y: controls.frame.maxY, width: bounds.width, height: rowHeight)
        if effectiveUserInterfaceLayoutDirection == .rightToLeft {
            for view in [field, expand, controls, closeButton, replacement].compactMap({ $0 }) {
                view.frame.origin.x = bounds.width - view.frame.maxX
            }
        }
    }

    func show(restoring saved: Input? = nil, focus: Bool = true) {
        if let saved {
            field.text = saved.text
            method = saved.method
            matchCase = saved.matchCase
        }
        updateMenu()
        measureQuery()
        if isHidden {
            isHidden = false
            onVisibilityChange?(true)
            superview?.setNeedsLayout()
            superview?.layoutIfNeeded()
            queryChanged()
        }
        guard saved == nil else { return }
        guard focus else { field.resignFirstResponder(); return }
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
        var label: String?
        if searching {
            label = "…"
        } else if total > 0 {
            label = String(localized: "\(index) of \(total)")
        } else {
            label = field.hasText ? String(localized: "No matches") : nil
        }
        if let part { label = label.map { $0 + "\n" + part } }
        guard count.text != label else { return }
        count.numberOfLines = part == nil ? 1 : 2
        count.text = label
        count.largeContentTitle = label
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
