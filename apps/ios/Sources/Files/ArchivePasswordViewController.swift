import UIKit

final class ArchivePasswordViewController: UIViewController {
    private let file: LocalAsset
    private let open: ([ArchiveEntry]) -> Void
    private let field = UITextField()
    private let status = promptLabel(
        String(localized: "The password stays on this device. Files you attach from this ZIP open without a password."),
        style: .footnote, color: .secondaryLabel)
    private lazy var unlock = promptButton(String(localized: "Unlock"), primary: true) { [weak self] in self?.submit() }
    private var request: Task<Void, Never>?

    init(file: LocalAsset, open: @escaping ([ArchiveEntry]) -> Void) {
        self.file = file
        self.open = open
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { request?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        field.isSecureTextEntry = true
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.borderStyle = .roundedRect
        field.placeholder = String(localized: "ZIP password")
        field.accessibilityLabel = field.placeholder
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.returnKeyType = .go
        field.addAction(UIAction { [weak self] _ in self?.submit() }, for: .editingDidEndOnExit)
        field.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            unlock.isEnabled = field.hasText
        }, for: .editingChanged)
        unlock.isEnabled = false
        let stack = UIStackView(arrangedSubviews: [field, unlock, status])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .interactive
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        scroll.addSubview(stack)
        let content = scroll.contentLayoutGuide
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 16),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
            field.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
        NotificationCenter.default.addObserver(self, selector: #selector(clearPassword),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        clearPassword()
    }

    @objc private func clearPassword() {
        field.text = nil
        unlock.isEnabled = false
    }

    private func submit() {
        guard request == nil, let password = field.text, !password.isEmpty else { return }
        clearPassword()
        field.isEnabled = false
        unlock.configuration?.showsActivityIndicator = true
        status.isHidden = true
        request = Task { [weak self, file] in
            do {
                let entries = try await ArchiveEntry.read(from: file.url, password: password)
                guard let self, !Task.isCancelled else { return }
                willMove(toParent: nil)
                view.removeFromSuperview()
                removeFromParent()
                open(entries)
            } catch {
                guard let self, !Task.isCancelled else { return }
                request = nil
                unlock.configuration?.showsActivityIndicator = false
                field.isEnabled = true
                status.text = error.localizedDescription
                status.textColor = .systemOrange
                status.isHidden = false
                if view.window != nil {
                    field.becomeFirstResponder()
                    UIAccessibility.post(notification: .announcement, argument: status.text)
                }
            }
        }
    }
}
