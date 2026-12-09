import UIKit

final class TerminalCommandReview: UIStackView, UITextViewDelegate {
    private weak var chat: ChatController?
    private var socket: Int
    private weak var writer: TerminalWriter?
    let script: TerminalScript?
    weak var scriptWriter: TerminalWriter?
    let field = UITextView()
    let cancel = UIButton(configuration: .plain())
    let newTerminal = UIButton(configuration: .plain())
    let reviewAgain = UIButton(configuration: .plain())
    let insert = UIButton(configuration: .plain())
    private let target = UIButton(configuration: .plain())
    private let directory = UILabel()
    private let hint = UILabel()
    private var ready = false
    var hasOutput = false {
        didSet { if hasOutput != oldValue { update() } }
    }

    private var line: String? {
        guard field.markedTextRange == nil, TerminalInput.canInsert(field.text) else { return nil }
        return field.text
    }

    init(_ code: String, chat: ChatController, socket: Int, script: TerminalScript? = nil) {
        self.chat = chat
        self.socket = socket
        self.script = script
        super.init(frame: .zero)
        axis = .vertical
        spacing = 4
        isLayoutMarginsRelativeArrangement = true
        directionalLayoutMargins = .init(top: 8, leading: 6, bottom: 0, trailing: 6)

        target.contentHorizontalAlignment = .leading
        target.configuration?.baseForegroundColor = .label
        target.configuration?.imagePlacement = .trailing
        target.configuration?.imagePadding = 6
        target.configuration?.contentInsets = .zero
        target.configuration?.titleLineBreakMode = .byWordWrapping
        target.accessibilityIdentifier = "terminal.destination"
        target.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        target.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            directory.isHidden.toggle()
            updateDisclosure()
        }, for: .primaryActionTriggered)
        directory.isHidden = true
        directory.lineBreakMode = .byCharWrapping
        for label in [directory, hint] {
            label.font = .preferredFont(forTextStyle: .footnote)
            label.adjustsFontForContentSizeCategory = true
            label.numberOfLines = 0
        }
        updateDisclosure()
        destination(machine: chat.machineName, folder: chat.cwd)
        addArrangedSubview(target)
        addArrangedSubview(directory)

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

    private func updateDisclosure() {
        target.configuration?.image = UIImage(systemName: directory.isHidden ? "chevron.down" : "chevron.up")
    }

    private func destination(machine: String, folder: String, label: String? = nil) {
        let checkout = folder.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? folder
        let title = [machine, checkout, label].compactMap { $0 }.joined(separator: " · ")
        target.configuration?.title = visibleApprovalText(title)
        directory.text = visibleApprovalText(String(localized: "Started in \(folder)"))
        target.accessibilityValue = directory.text
    }

    func wait(machine: String, folder: String, noticeVisible: Bool) {
        destination(machine: machine, folder: folder)
        ready = false
        if hint.isHidden != noticeVisible { hint.isHidden = noticeVisible }
        hint.textColor = .secondaryLabel
        hint.text = String(localized: "Connecting…")
        update()
    }

    func show(machine: String, folder: String, label: String, chat: ChatController, writer: TerminalWriter, problem: String?) {
        destination(machine: machine, folder: folder, label: label)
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
        guard ready, hasOutput, self.chat === chat, self.writer === writer, socket == writer.subscription.socketID else { return nil }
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
        reviewAgain.isEnabled = needsReview && hasOutput
        if insert.isHidden != needsReview { insert.isHidden = needsReview }
        insert.isEnabled = ready && hasOutput && writer != nil && chat != nil && line != nil
        guard ready else { return }
        hint.textColor = .secondaryLabel
        if !hasOutput {
            hint.text = String(localized: "Waiting for terminal output…")
        } else if needsReview {
            hint.text = String(localized: "Check this terminal before inserting.")
        } else if insert.isEnabled {
            hint.text = String(localized: "Check the prompt. Insert sends text without Return. A program can still act immediately.")
        } else {
            hint.textColor = .systemOrange
            hint.text = String(localized: "Use one line of visible text.")
        }
    }
}
