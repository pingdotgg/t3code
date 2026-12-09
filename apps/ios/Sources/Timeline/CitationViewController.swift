import UIKit

final class CitationViewController: UIViewController {
    private let citation: AssistantCitation
    private let source: String
    var goToMessage: (() -> Void)?

    init(citation: AssistantCitation, source: String) {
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
        if let note = citation.comment, !note.isEmpty {
            append("\n\n" + String(localized: "Comment") + "\n", style: .headline)
            append(note)
        }
        append("\n\n" + source, color: .secondaryLabel, style: .subheadline)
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
}
