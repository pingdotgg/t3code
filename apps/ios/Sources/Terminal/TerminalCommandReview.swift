import UIKit

final class TerminalCommandReview: UIStackView, UITextViewDelegate {
    weak var chat: ChatController?
    let socket: Int
    private(set) weak var writer: TerminalWriter?
    let field = UITextView()
    let cancel = UIButton(configuration: .plain())
    let insert = UIButton(configuration: .plain())
    private let target = UILabel()
    private let hint = UILabel()
    private var changed = false

    var line: String? {
        guard !changed, writer != nil, field.markedTextRange == nil, TerminalInput.canInsert(field.text) else { return nil }
        return field.text
    }

    init(_ code: String, chat: ChatController, socket: Int) {
        self.chat = chat
        self.socket = socket
        super.init(frame: .zero)
        axis = .vertical
        spacing = 4
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 8, leading: 6, bottom: 0, trailing: 6)

        target.text = visibleApprovalText("\(chat.machineName)\n\(chat.cwd)")
        target.lineBreakMode = .byCharWrapping
        for label in [target, hint] {
            label.font = .preferredFont(forTextStyle: .footnote)
            label.adjustsFontForContentSizeCategory = true
            label.numberOfLines = 0
        }
        addArrangedSubview(target)

        field.accessibilityLabel = String(localized: "Insert in Terminal…")
        field.accessibilityIdentifier = "terminal.review"
        field.backgroundColor = .secondarySystemBackground
        field.font = UIFontMetrics.default.scaledFont(for: .monospacedSystemFont(ofSize: 16, weight: .regular))
        field.adjustsFontForContentSizeCategory = true
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.smartDashesType = .no
        field.smartQuotesType = .no
        field.smartInsertDeleteType = .no
        field.inlinePredictionType = .no
        field.writingToolsBehavior = .none
        field.text = code
        field.delegate = self
        field.heightAnchor.constraint(equalToConstant: 64).isActive = true
        addArrangedSubview(field)
        addArrangedSubview(hint)

        cancel.configuration?.title = String(localized: "Cancel")
        insert.configuration?.title = String(localized: "Insert")
        insert.accessibilityIdentifier = "terminal.insert"
        let actions = UIStackView(arrangedSubviews: [cancel, UIView(), insert])
        actions.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        addArrangedSubview(actions)
        update()
    }

    required init(coder: NSCoder) { fatalError() }

    func textViewDidChange(_ textView: UITextView) { update() }

    func attach(_ writer: TerminalWriter, tab: TerminalTab, machine: String) {
        guard !changed, self.writer == nil else { return }
        self.writer = writer
        target.text = visibleApprovalText("\(machine) · \(tab.id)\n\(tab.cwd)")
        update()
    }

    func invalidate() {
        changed = true
        update()
    }

    private func update() {
        insert.isEnabled = line != nil
        hint.textColor = .secondaryLabel
        if changed {
            hint.textColor = .systemOrange
            hint.text = String(localized: "Cannot insert here. Check the terminal and choose Insert in Terminal again.")
        } else if writer == nil {
            hint.text = String(localized: "Connecting…")
        } else if insert.isEnabled {
            hint.text = String(localized: "Check the prompt. Insert sends text without Return.")
        } else {
            hint.textColor = .systemOrange
            hint.text = String(localized: "Use one line of visible text.")
        }
    }
}
