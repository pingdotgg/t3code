import UIKit

final class TerminalKeyboard: UITextField, UITextFieldDelegate {
    var onInput: ((String) -> Void)?
    var onPaste: (() -> Void)?
    weak var page: UIViewController?
    let keys = UIStackView()
    private lazy var keyHeight = keys.heightAnchor.constraint(equalToConstant: 44)

    // Keep a character behind the caret so iOS repeats a held Backspace.
    private let sentinel = "\u{200B}"
    private var sent = ""
    private let control = UIButton(configuration: .plain())

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        textColor = .clear
        tintColor = .clear
        isAccessibilityElement = false
        autocapitalizationType = .none
        autocorrectionType = .no
        spellCheckingType = .no
        smartDashesType = .no
        smartQuotesType = .no
        smartInsertDeleteType = .no
        writingToolsBehavior = .none
        inlinePredictionType = .no
        addTarget(self, action: #selector(changed), for: .editingChanged)
        inputAssistantItem.leadingBarButtonGroups = []
        inputAssistantItem.trailingBarButtonGroups = []
        configureKeys()
    }

    required init?(coder: NSCoder) { nil }

    func textFieldDidBeginEditing(_ textField: UITextField) {
        reset()
        // The first controller layout can precede the surface's first nonzero width.
        // Fit again before UIKit animates the keys up from the command review.
        UIView.performWithoutAnimation {
            fitKeys()
            keys.isHidden = false
            keys.superview?.layoutIfNeeded()
        }
    }

    func textFieldDidEndEditing(_ textField: UITextField) {
        keys.isHidden = true
    }

    func reset() {
        text = sentinel
        sent = sentinel
        control.isSelected = false
    }

    @objc private func changed() {
        guard markedTextRange == nil else { return }
        let current = text ?? ""
        // An IME can replace committed scalars as the next syllable is entered.
        let common = zip(sent.unicodeScalars, current.unicodeScalars).prefix { $0 == $1 }.count
        let removed = String(sent.unicodeScalars.dropFirst(common))
        let added = String(current.unicodeScalars.dropFirst(common))
        if !removed.isEmpty { onInput?(String(repeating: "\u{7F}", count: removed.count)) }
        if !added.isEmpty { emit(added == "\n" || added == "\r\n" ? "\r" : added) }
        sent = current
        if current.isEmpty || current.last?.isWhitespace == true {
            reset()
        } else if current.count > 64 {
            sent = sentinel + current.suffix(1)
            text = sent
        }
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if markedTextRange == nil {
            emit("\r")
            reset()
        }
        return false
    }

    func textFieldDidChangeSelection(_ textField: UITextField) {
        // The space-bar trackpad can move the caret in front of the invisible sentinel.
        guard markedTextRange == nil, text?.hasPrefix(sentinel) == true,
            let selection = selectedTextRange,
            let first = position(from: beginningOfDocument, offset: 1),
            compare(selection.start, to: first) == .orderedAscending
        else { return }
        let end = compare(selection.end, to: first) == .orderedAscending ? first : selection.end
        selectedTextRange = textRange(from: first, to: end)
    }

    override func paste(_ sender: Any?) {
        if markedTextRange != nil {
            unmarkText()
            changed()
        }
        reset()
        onPaste?()
    }

    private func emit(_ text: String) {
        onInput?(control.isSelected ? TerminalInput.control(text) : text)
        control.isSelected = false
    }

    private static let specialKeys = [
        UIKeyCommand.inputEscape: "\u{1B}", "\t": "\t",
        UIKeyCommand.inputLeftArrow: "\u{1B}[D", UIKeyCommand.inputRightArrow: "\u{1B}[C",
        UIKeyCommand.inputUpArrow: "\u{1B}[A", UIKeyCommand.inputDownArrow: "\u{1B}[B",
    ]

    private lazy var shortcuts: [UIKeyCommand] = {
        func command(_ input: String, _ flags: UIKeyModifierFlags) -> UIKeyCommand {
            let key = UIKeyCommand(input: input, modifierFlags: flags, action: #selector(pressed(_:)))
            key.wantsPriorityOverSystemBehavior = true
            return key
        }
        let special = Self.specialKeys.keys.flatMap { [command($0, []), command($0, .control)] }
        let control = "abcdefghijklmnopqrstuvwxyz@[\\]^_?- ".map { command(String($0), .control) }
        return special + control + [command("\t", .shift)]
    }()

    override var keyCommands: [UIKeyCommand]? { markedTextRange == nil ? shortcuts : nil }

    @objc private func pressed(_ key: UIKeyCommand) {
        guard let input = key.input else { return }
        let sequence =
            key.modifierFlags.contains(.shift) && input == "\t"
            ? "\u{1B}[Z" : Self.specialKeys[input] ?? input
        emit(key.modifierFlags.contains(.control) ? TerminalInput.control(sequence) : sequence)
        reset()
    }

    private var toolKeys: (tools: UIButton, thread: UIButton, shortcuts: [(WorkspaceAction, UIButton)], keys: [UIView])?

    func fitKeys() {
        guard let width = superview?.bounds.width, width > 0,
              let page, let nav = page.navigationController as? ThreadTools else { return }
        if toolKeys == nil {
            let current = { [weak page] in page }
            let buttons = ThreadTools.keyboardButtons("terminal", page: current)
            let shortcuts = [WorkspaceAction.files, .changes].map {
                ($0, ThreadTools.keyboardShortcut($0, prefix: "terminal", page: current))
            }
            toolKeys = (buttons.tools, buttons.thread, shortcuts, keys.arrangedSubviews)
        }
        guard let toolKeys else { return }
        let showThread = (nav.parent as? ToolPane)?.showsThread == true
        var buttons: [UIView] = showThread ? [toolKeys.tools, toolKeys.thread] : [toolKeys.tools]
        let slots = Int(width / 44)
        let wrap = slots < buttons.count + toolKeys.keys.count
        // Keep the four arrows and Hide keyboard together on the second row.
        let movement = 5
        let free = slots - buttons.count - toolKeys.keys.count + (wrap ? movement : 0)
        if free > 0 {
            buttons += toolKeys.shortcuts.filter { nav.availableTools.contains($0.0) }.prefix(free).map { $0.1 }
        }
        buttons += toolKeys.keys
        let axis: NSLayoutConstraint.Axis = wrap ? .vertical : .horizontal
        if axis == keys.axis {
            let visible = keys.arrangedSubviews.flatMap { ($0 as? UIStackView)?.arrangedSubviews ?? [$0] }
            if visible == buttons { return }
        }
        keys.arrangedSubviews.forEach { $0.removeFromSuperview() }
        keys.axis = axis
        keyHeight.constant = wrap ? 88 : 44
        if wrap {
            for group in [buttons.dropLast(movement), buttons.suffix(movement)] {
                let row = UIStackView(arrangedSubviews: Array(group))
                row.distribution = .fillEqually
                keys.addArrangedSubview(row)
            }
        } else {
            buttons.forEach { keys.addArrangedSubview($0) }
        }
    }

    private func configureKeys() {
        keys.isHidden = true
        keys.distribution = .fillEqually
        keys.maximumContentSizeCategory = .large
        keys.addInteraction(UILargeContentViewerInteraction())
        keyHeight.priority = .init(999)
        keyHeight.isActive = true

        func key(_ label: String, symbol: String? = nil, sequence: String? = nil) {
            var config = UIButton.Configuration.plain()
            config.contentInsets = .zero
            if let symbol { config.image = UIImage(systemName: symbol) } else { config.title = label }
            let button = UIButton(
                configuration: config,
                primaryAction: UIAction { [weak self] _ in
                    guard let self, isFirstResponder else { return }
                    if let sequence { emit(sequence) } else { resignFirstResponder() }
                    reset()
                })
            button.accessibilityLabel = label
            button.tintColor = .label
            keys.addArrangedSubview(button)
        }
        key("Esc", sequence: "\u{1B}")
        key("Tab", symbol: "arrow.right.to.line", sequence: "\t")
        control.setTitle("Ctrl", for: .normal)
        control.configuration?.contentInsets = .zero
        control.changesSelectionAsPrimaryAction = true
        control.accessibilityLabel = String(localized: "Control")
        control.configurationUpdateHandler = { button in
            button.configuration?.baseForegroundColor = button.isSelected ? .systemBlue : .label
            button.configuration?.background.backgroundColor = button.isSelected ? .tertiarySystemFill : .clear
        }
        keys.addArrangedSubview(control)
        key(String(localized: "Left"), symbol: "arrow.left", sequence: "\u{1B}[D")
        key(String(localized: "Down"), symbol: "arrow.down", sequence: "\u{1B}[B")
        key(String(localized: "Up"), symbol: "arrow.up", sequence: "\u{1B}[A")
        key(String(localized: "Right"), symbol: "arrow.right", sequence: "\u{1B}[C")
        key(String(localized: "Hide keyboard"), symbol: "keyboard.chevron.compact.down")
        for button in keys.arrangedSubviews {
            button.largeContentTitle = button.accessibilityLabel
            button.showsLargeContentViewer = true
        }
    }
}
