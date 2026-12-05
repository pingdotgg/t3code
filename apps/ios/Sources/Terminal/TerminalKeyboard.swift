import UIKit

final class TerminalKeyboard: UITextField, UITextFieldDelegate {
    var onInput: ((String) -> Void)?
    var onPaste: (() -> Void)?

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
        addTarget(self, action: #selector(reset), for: .editingDidBegin)
        addTarget(self, action: #selector(changed), for: .editingChanged)
        inputAssistantItem.leadingBarButtonGroups = []
        inputAssistantItem.trailingBarButtonGroups = []
        inputAccessoryView = makeAccessory()
    }

    required init?(coder: NSCoder) { nil }

    @objc func reset() {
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

    private func makeAccessory() -> UIView {
        let bar = UIInputView(frame: CGRect(x: 0, y: 0, width: 320, height: 44), inputViewStyle: .keyboard)
        bar.backgroundColor = .black
        bar.autoresizingMask = [.flexibleWidth]
        let row = UIStackView()
        row.distribution = .fillEqually
        row.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: bar.safeAreaLayoutGuide.trailingAnchor),
            row.topAnchor.constraint(equalTo: bar.topAnchor),
            row.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
        ])
        func key(_ label: String, symbol: String? = nil, sequence: String? = nil) {
            var config = UIButton.Configuration.plain()
            config.contentInsets = .zero
            if let symbol { config.image = UIImage(systemName: symbol) } else { config.title = label }
            let button = UIButton(
                configuration: config,
                primaryAction: UIAction { [weak self] _ in
                    if let sequence { self?.emit(sequence) } else { self?.resignFirstResponder() }
                    self?.reset()
                })
            button.accessibilityLabel = label
            button.tintColor = .label
            row.addArrangedSubview(button)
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
        row.addArrangedSubview(control)
        key(String(localized: "Left"), symbol: "arrow.left", sequence: "\u{1B}[D")
        key(String(localized: "Down"), symbol: "arrow.down", sequence: "\u{1B}[B")
        key(String(localized: "Up"), symbol: "arrow.up", sequence: "\u{1B}[A")
        key(String(localized: "Right"), symbol: "arrow.right", sequence: "\u{1B}[C")
        key(String(localized: "Hide keyboard"), symbol: "keyboard.chevron.compact.down")
        return bar
    }
}
