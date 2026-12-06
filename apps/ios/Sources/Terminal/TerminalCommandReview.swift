import UIKit

final class TerminalCommandReview: UIStackView, UITextViewDelegate {
    private weak var chat: ChatController?
    private var socket: Int
    private weak var writer: TerminalWriter?
    let field = UITextView()
    let cancel = UIButton(configuration: .plain())
    let newTerminal = UIButton(configuration: .plain())
    let reviewAgain = UIButton(configuration: .plain())
    let insert = UIButton(configuration: .plain())
    private let target = UILabel()
    private let hint = UILabel()
    private var ready = false

    private var line: String? {
        guard field.markedTextRange == nil, TerminalInput.canInsert(field.text) else { return nil }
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
        newTerminal.configuration?.title = String(localized: "New Terminal")
        newTerminal.accessibilityIdentifier = "terminal.new"
        reviewAgain.configuration?.title = String(localized: "Review again")
        reviewAgain.accessibilityIdentifier = "terminal.reviewAgain"
        insert.configuration?.title = String(localized: "Insert")
        insert.accessibilityIdentifier = "terminal.insert"
        for button in [cancel, newTerminal, reviewAgain, insert] {
            button.configuration?.contentInsets = .init(top: 4, leading: 8, bottom: 4, trailing: 8)
            button.configuration?.titleLineBreakMode = .byWordWrapping
        }
        let actions = UIStackView(arrangedSubviews: [cancel, newTerminal, UIView(), reviewAgain, insert])
        actions.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        addArrangedSubview(actions)
        update()
    }

    required init(coder: NSCoder) { fatalError() }

    func textViewDidChange(_ textView: UITextView) { update() }

    func wait(machine: String, folder: String, noticeVisible: Bool) {
        target.text = visibleApprovalText("\(machine)\n\(folder)")
        ready = false
        if hint.isHidden != noticeVisible { hint.isHidden = noticeVisible }
        hint.textColor = .secondaryLabel
        hint.text = String(localized: "Connecting…")
        update()
    }

    func show(machine: String, tab: TerminalTab, chat: ChatController, writer: TerminalWriter, problem: String?) {
        let folder = String(localized: "Started in \(tab.cwd)")
        target.text = visibleApprovalText("\(machine) · \(tab.id)\n\(folder)")
        ready = problem == nil
        if hint.isHidden { hint.isHidden = false }
        if let problem {
            hint.textColor = .systemOrange
            hint.text = problem
        } else if self.chat === chat, socket == writer.subscription.socketID, self.writer == nil || self.writer === writer {
            self.writer = writer
        } else {
            invalidate()
            return
        }
        update()
    }

    func reviewed(_ writer: TerminalWriter, in chat: ChatController) {
        guard ready else { return }
        self.chat = chat
        socket = writer.subscription.socketID
        self.writer = writer
        update()
    }

    func approvedLine(for writer: TerminalWriter, in chat: ChatController) -> String? {
        guard ready, self.chat === chat, self.writer === writer, socket == writer.subscription.socketID else { return nil }
        return line
    }

    func invalidate() {
        chat = nil
        writer = nil
        update()
    }

    private func update() {
        let needsReview = ready && chat == nil
        if reviewAgain.isHidden == needsReview { reviewAgain.isHidden = !needsReview }
        if insert.isHidden != needsReview { insert.isHidden = needsReview }
        insert.isEnabled = ready && writer != nil && chat != nil && line != nil
        guard ready else { return }
        hint.textColor = .secondaryLabel
        if needsReview {
            hint.text = String(localized: "Check this terminal before inserting.")
        } else if insert.isEnabled {
            hint.text = String(localized: "Check the prompt. Insert sends text without Return. A program can still act immediately.")
        } else {
            hint.textColor = .systemOrange
            hint.text = String(localized: "Use one line of visible text.")
        }
    }
}
