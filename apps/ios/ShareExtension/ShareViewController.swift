import UIKit

final class ShareViewController: UIViewController {
    private enum Input {
        case text(String)
        case attachment(NSItemProvider)
    }

    private let navigation = UINavigationItem(title: "T3 Native")
    private let preview = UITextView()
    private let photo = UIImageView()
    private var inputs: ArraySlice<Input> = []
    private var draft: SharedInbox.Draft?
    private var progress: Progress?

    deinit {
        draft?.cancel()
        progress?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        view.backgroundColor = .black
        preferredContentSize = CGSize(width: 420, height: 300)

        let bar = UINavigationBar()
        navigation.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in self?.cancel() })
        bar.items = [navigation]
        preview.isEditable = false
        preview.backgroundColor = .clear
        preview.font = .preferredFont(forTextStyle: .body)
        preview.adjustsFontForContentSizeCategory = true
        photo.contentMode = .scaleAspectFit
        photo.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        photo.isHidden = true
        let stack = UIStackView(arrangedSubviews: [bar, photo, preview])
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        let height = photo.heightAnchor.constraint(equalTo: safe.heightAnchor, multiplier: 0.42)
        height.priority = .defaultHigh
        preview.textContainerInset = UIEdgeInsets(top: 16, left: 0, bottom: 16, right: 0)
        NSLayoutConstraint.activate([
            height,
            stack.topAnchor.constraint(equalTo: safe.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -16),
        ])
        prepare()
    }

    private func prepare() {
        navigation.rightBarButtonItem = nil
        preview.text = String(localized: "Loading…")
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        inputs = items.flatMap { item in
            let body = item.attributedContentText.map { [Input.text($0.string)] } ?? []
            return body + (item.attachments ?? []).map(Input.attachment)
        }[...]
        do {
            draft = try SharedInbox().begin()
            loadNext()
        } catch {
            failed(error)
        }
    }

    private func loadNext() {
        guard let draft else { return }
        progress = nil
        do {
            while let input = inputs.popFirst() {
                switch input {
                case .text(let text):
                    try draft.add(text: text)
                case .attachment(let provider):
                    progress = draft.add(provider) { [weak self] result in
                        Task { @MainActor in
                            guard let self, self.draft === draft else { return }
                            switch result {
                            case .success: self.loadNext()
                            case .failure(let error): self.failed(error)
                            }
                        }
                    }
                    return
                }
            }
            let content = draft.preview
            guard !content.isEmpty else { throw SharedInbox.Problem.empty }
            preview.text = String(localized: "Open T3 Native to review before sending.") + "\n\n" + content
            Task { [weak self] in
                let image = await Task.detached { draft.firstThumbnail() }.value
                guard let self, self.draft === draft, let image else { return }
                photo.image = UIImage(cgImage: image)
                photo.isHidden = false
            }
            navigation.rightBarButtonItem = UIBarButtonItem(systemItem: .save, primaryAction: UIAction { [weak self] _ in self?.save() })
        } catch {
            failed(error)
        }
    }

    private func save() {
        guard let draft else { return }
        do {
            try draft.commit()
            self.draft = nil
            view.isUserInteractionEnabled = false
            extensionContext?.completeRequest(returningItems: nil)
        } catch {
            // Some providers can supply a temporary file only once.
            preview.text = SharedInbox.Problem.unavailable.localizedDescription + "\n\n" + draft.preview
            navigation.rightBarButtonItem = UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Retry")) { [weak self] _ in
                self?.save()
            })
        }
    }

    private func reset() {
        draft?.cancel()
        draft = nil
        progress?.cancel()
        progress = nil
        inputs = []
    }

    private func failed(_ error: Error) {
        reset()
        preview.text = (error as? SharedInbox.Problem ?? .unavailable).localizedDescription
        navigation.rightBarButtonItem = UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Retry")) { [weak self] _ in
            self?.prepare()
        })
    }

    private func cancel() {
        reset()
        view.isUserInteractionEnabled = false
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed { reset() }
    }
}
