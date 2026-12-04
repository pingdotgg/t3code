import UIKit

final class ReviewReplyViewController: UIViewController, UITextViewDelegate {
    var onSaved: (() -> Void)?
    var onBodyChanged: ((String) -> Void)?
    private let context: String
    private let action: String
    private let requiresBody: Bool
    private let initialTitle: String?
    private let initialBody: String
    private let save: (String, String) async throws -> Void
    private let titleField = UITextField()
    private let editor = UITextView()
    private var posting = false

    init(title: String, context: String, action: String, subject: String? = nil, body: String = "",
         requiresBody: Bool = true, save: @escaping (String, String) async throws -> Void) {
        self.context = context
        self.action = action
        self.initialTitle = subject
        self.initialBody = body
        self.requiresBody = requiresBody
        self.save = save
        super.init(nibName: nil, bundle: nil)
        self.title = title
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.cancel()
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: action, primaryAction: UIAction { [weak self] _ in
            self?.post()
        })
        let target = UILabel()
        target.font = .preferredFont(forTextStyle: .subheadline)
        target.adjustsFontForContentSizeCategory = true
        target.textColor = .secondaryLabel
        target.numberOfLines = 3
        target.text = context
        titleField.placeholder = String(localized: "Title")
        titleField.font = .preferredFont(forTextStyle: .headline)
        titleField.adjustsFontForContentSizeCategory = true
        titleField.text = initialTitle
        titleField.isHidden = initialTitle == nil
        titleField.addAction(UIAction { [weak self] _ in self?.update() }, for: .editingChanged)
        titleField.addAction(UIAction { [weak self] _ in self?.editor.becomeFirstResponder() }, for: .editingDidEndOnExit)
        editor.font = .preferredFont(forTextStyle: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.backgroundColor = .clear
        editor.delegate = self
        editor.text = initialBody
        editor.textContainer.lineFragmentPadding = 0
        editor.accessibilityLabel = title
        let stack = UIStackView(arrangedSubviews: [target, titleField, editor])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
        update()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if initialTitle == "" { titleField.becomeFirstResponder() } else { editor.becomeFirstResponder() }
    }

    private var subject: String { (titleField.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    private var hasUnsavedChanges: Bool {
        onBodyChanged == nil && (editor.text != initialBody || (titleField.text ?? "") != (initialTitle ?? ""))
    }

    func textViewDidChange(_ textView: UITextView) {
        onBodyChanged?(textView.text)
        update()
    }

    private func update() {
        let titleValid = initialTitle == nil || (!subject.isEmpty && subject.utf16.count <= 1024)
        let bodyValid = !requiresBody || !editor.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        navigationItem.rightBarButtonItem?.isEnabled = !posting && titleValid && bodyValid && editor.text.utf16.count <= 65_536
        navigationItem.leftBarButtonItem?.isEnabled = !posting
        titleField.isEnabled = !posting
        editor.isEditable = !posting
        navigationController?.isModalInPresentation = posting || hasUnsavedChanges
    }

    private func cancel() {
        guard hasUnsavedChanges else { dismiss(animated: true); return }
        let alert = UIAlertController(title: String(localized: "Discard changes?"), message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Keep editing"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in self?.dismiss(animated: true) })
        present(alert, animated: true)
    }

    private func post() {
        guard !posting else { return }
        posting = true
        update()
        Task {
            do {
                try await save(subject, editor.text)
                dismiss(animated: true, completion: onSaved)
            } catch {
                posting = false
                update()
                let alert = UIAlertController(title: String(localized: "Couldn’t save"), message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                present(alert, animated: true)
            }
        }
    }
}
