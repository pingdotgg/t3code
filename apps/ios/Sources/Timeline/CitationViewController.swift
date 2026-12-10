import UIKit

final class CitationViewController: UIViewController, UITextViewDelegate {
    private let citation: AssistantCitation
    private let source: String?
    var goToMessage: (() -> Void)?
    var saveComment: ((String) throws -> Void)?
    private lazy var editor = UITextView()
    private lazy var clear = UIButton(type: .system)

    init(citation: AssistantCitation, source: String? = nil) {
        self.citation = citation
        self.source = source
        super.init(nibName: nil, bundle: nil)
        title = String(localized: "Assistant quote")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        let body = UITextView()
        body.isEditable = false
        body.backgroundColor = .black
        body.alwaysBounceVertical = true
        body.textContainerInset = .init(top: 18, left: 15, bottom: 18, right: 15)
        let content = NSMutableAttributedString()
        func append(_ text: String, color: UIColor = .label, style: UIFont.TextStyle = .body) {
            content.append(NSAttributedString(string: text, attributes: [
                .foregroundColor: color, .font: UIFont.preferredFont(forTextStyle: style)
            ]))
        }
        var prefix = citation.prefix
        var suffix = citation.suffix
        if !prefix.isEmpty, citation.start > prefix.utf16.count {
            if let space = prefix.firstIndex(where: \.isWhitespace) { prefix = String(prefix[space...]) }
            prefix = "…" + prefix
        }
        if suffix.utf16.count == 32 {
            if let space = suffix.lastIndex(where: \.isWhitespace), space != suffix.startIndex {
                suffix = String(suffix[..<space])
            }
            suffix += "…"
        }
        append(prefix, color: .secondaryLabel)
        append(citation.text, style: .headline)
        append(suffix, color: .secondaryLabel)
        if saveComment != nil {
            body.attributedText = content
            showEditor(below: body)
            return
        }
        if let note = citation.comment, !note.isEmpty {
            append("\n\n" + String(localized: "Comment") + "\n", style: .headline)
            append(note)
        }
        if let source { append("\n\n" + source, color: .secondaryLabel, style: .subheadline) }
        body.attributedText = content
        view = body
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .action, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            let share = UIActivityViewController(activityItems: [citation.text], applicationActivities: nil)
            share.popoverPresentationController?.barButtonItem = navigationItem.leftBarButtonItem
            present(share, animated: true)
        })
        var buttons = [UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Copy quote")) { [citation] _ in
            UIPasteboard.general.string = citation.text
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        })]
        if let goToMessage {
            buttons.append(.flexibleSpace())
            buttons.append(UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Go to message")) { [weak self] _ in
                self?.dismiss(animated: true, completion: goToMessage)
            }))
        }
        toolbarItems = buttons
        navigationController?.isToolbarHidden = false
    }

    private func showEditor(below quote: UITextView) {
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .save, primaryAction: UIAction { [weak self] _ in
            guard let self, let saveComment else { return }
            do {
                try saveComment(editor.text)
                dismiss(animated: true)
            } catch {
                let alert = UIAlertController(title: String(localized: "Couldn’t save"), message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                present(alert, animated: true)
            }
        })
        let label = UILabel()
        label.font = .preferredFont(forTextStyle: .headline)
        label.adjustsFontForContentSizeCategory = true
        label.text = String(localized: "Comment (optional)")
        clear.setTitle(String(localized: "Clear"), for: .normal)
        clear.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            editor.text = ""
            textViewDidChange(editor)
            editor.becomeFirstResponder()
        }, for: .touchUpInside)
        let header = UIStackView(arrangedSubviews: [label, clear])
        header.spacing = 8
        editor.accessibilityIdentifier = "composer.quoteComment"
        editor.accessibilityLabel = label.text
        editor.font = .preferredFont(forTextStyle: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.backgroundColor = .clear
        editor.textContainer.lineFragmentPadding = 0
        editor.text = citation.comment ?? ""
        editor.delegate = self
        quote.textContainerInset = .init(top: 12, left: 0, bottom: 12, right: 0)
        quote.textContainer.lineFragmentPadding = 0
        let stack = UIStackView(arrangedSubviews: [quote, header, editor])
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            quote.heightAnchor.constraint(equalTo: stack.heightAnchor, multiplier: 0.38),
            clear.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            clear.widthAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        textViewDidChange(editor)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if saveComment != nil { editor.becomeFirstResponder() }
    }

    func textViewDidChange(_ textView: UITextView) {
        let changed = editor.text.trimmingCharacters(in: .whitespacesAndNewlines) != (citation.comment ?? "")
        clear.isEnabled = !editor.text.isEmpty
        navigationItem.rightBarButtonItem?.isEnabled = changed
        navigationController?.isModalInPresentation = changed
    }
}
