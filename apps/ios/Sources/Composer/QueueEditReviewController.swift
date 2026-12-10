import UIKit

final class QueueEditReviewController: UIViewController {
    private let saved: ComposerDraft.SavedMessage
    private let queued: QueuedEdit?
    private let replace: (() -> Void)?
    private let separate: () -> Void
    private let discard: () -> Void

    init(saved: ComposerDraft.SavedMessage, queued: QueuedEdit?, replace: (() -> Void)?,
         separate: @escaping () -> Void, discard: @escaping () -> Void) {
        self.saved = saved
        self.queued = queued
        self.replace = replace
        self.separate = separate
        self.discard = discard
        super.init(nibName: nil, bundle: nil)
        title = String(localized: "Review edit")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .trash, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            let alert = UIAlertController(title: String(localized: "Discard draft?"), message: saved.preview, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
                guard let self else { return }
                dismiss(animated: true, completion: discard)
            })
            present(alert, animated: true)
        })

        let body = UITextView()
        body.backgroundColor = .black
        body.isEditable = false
        body.textContainer.lineFragmentPadding = 0
        body.textContainerInset = .init(top: 16, left: 0, bottom: 16, right: 0)
        let text = NSMutableAttributedString()
        func append(_ value: String, style: UIFont.TextStyle, color: UIColor = .label) {
            text.append(NSAttributedString(string: value, attributes: [
                .font: UIFont.preferredFont(forTextStyle: style), .foregroundColor: color
            ]))
        }
        func version(_ title: String, text: String, files: [String]) {
            append(title, style: .headline)
            if !text.isEmpty { append("\n" + text, style: .body) }
            for file in files { append("\n" + visibleApprovalText(file), style: .subheadline, color: .secondaryLabel) }
        }
        version(String(localized: "Your edit"), text: saved.message.text,
                files: (saved.queuedFileNames ?? []) + saved.message.attachments.map(\.name))
        if let queued {
            version("\n\n" + String(localized: "In queue"),
                    text: ComposerReference.display(queued.originalText, context: queued.context),
                    files: queued.files.compactMap { $0["name"].string })
            append("\n\n" + String(localized: "Review the replacement before saving. It keeps the current queued files."),
                   style: .footnote, color: .secondaryLabel)
        }
        if saved.queuedFileNames?.isEmpty == false {
            append("\n\n" + String(localized: "A separate draft includes only files from this device."),
                   style: .footnote, color: .secondaryLabel)
        }
        body.attributedText = text
        let stack = UIStackView(arrangedSubviews: [body])
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        func action(_ title: String, primary: Bool, handler: @escaping () -> Void) {
            var config: UIButton.Configuration = primary ? .filled() : .plain()
            config.title = title
            let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true, completion: handler)
            })
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
            stack.addArrangedSubview(button)
        }
        if let replace { action(String(localized: "Replace queued message…"), primary: true, handler: replace) }
        action(String(localized: "Use as separate draft"), primary: replace == nil, handler: separate)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            stack.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -8)
        ])
    }
}
