import UIKit

// Keep the destination and any name conflict in the file pane, including across a fold.
final class FileCopyViewController: UITableViewController {
    enum Contents {
        case draft
        case comparison(result: String?)
    }

    enum Failure: Error {
        case occupied
        case message(String)
    }

    private let name = ProjectField()
    private let path = UIButton(configuration: .plain())
    let files: WorkspaceFiles
    private let directory: String
    private let checkout: FileCheckout?
    private let contents: Contents
    private let create: (String, String?) async -> Result<SourceFileViewController, Failure>
    private let versions = UISegmentedControl(items: [String(localized: "Result"), String(localized: "Draft")])
    private let help = UILabel()
    private let problem = UILabel()
    private let suggestion = UIButton(type: .system)
    private lazy var fields = UIStackView(arrangedSubviews: [name, problem, suggestion, path, help])
    private lazy var form = ProjectFormCell(fields)
    private var base: String
    private var occupied = Set<String>()
    private var lookup: Task<Void, Never>?

    init(filename: String, files: WorkspaceFiles, directory: String, checkout: FileCheckout?, contents: Contents,
         create: @escaping (String, String?) async -> Result<SourceFileViewController, Failure>) {
        self.files = files
        self.directory = directory
        self.checkout = checkout
        self.contents = contents
        self.create = create
        base = filename + ".copy.txt"
        super.init(style: .plain)
        title = String(localized: "Save a Copy")
        name.text = base
        name.accessibilityLabel = String(localized: "File name")
        name.borderStyle = .roundedRect
        name.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        name.addTarget(self, action: #selector(beginEditingName), for: .editingDidBegin)
        name.addTarget(self, action: #selector(nameChanged), for: .editingChanged)
        name.addTarget(self, action: #selector(submit), for: .editingDidEndOnExit)
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Create"), style: .done,
                                                          target: self, action: #selector(submit))
        navigationItem.rightBarButtonItem?.accessibilityLabel = String(localized: "Create")
        updateLocation("\(files.environment.name) · \(CheckoutPath.folderName(files.cwd))")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard let window = view.window, let create = navigationItem.rightBarButtonItem else { return }
        let cover = enclosingWorkspace?.hasHinge == true && window.bounds.width < 600
        guard cover != (create.image != nil) else { return }
        create.title = cover ? nil : String(localized: "Create")
        create.image = cover ? UIImage(systemName: "checkmark") : nil
    }

    func updateLocation(_ location: String) {
        let display = visibleApprovalText([location, checkout?.name].compactMap { $0 }.joined(separator: " · "))
        guard path.configuration?.title != display else { return }
        path.configuration?.title = display
        path.accessibilityLabel = display
        if isViewLoaded { resizeForm() }
    }

    private func resizeForm() {
        updateAccessibleFields()
        // The height changes when the conflict explanation and suggested name disappear.
        UIView.performWithoutAnimation {
            tableView.performBatchUpdates(nil)
            tableView.layoutIfNeeded()
        }
    }

    private func updateAccessibleFields() {
        // A table cell can cache the controls that were visible before the name conflict.
        form.accessibilityElements = fields.arrangedSubviews.filter { !$0.isHidden }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .interactive
        tableView.separatorStyle = .none
        versions.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        versions.selectedSegmentIndex = 0
        versions.addTarget(self, action: #selector(versionChanged), for: .valueChanged)
        updateHelp()
        problem.isHidden = true
        problem.textColor = .systemOrange
        suggestion.isHidden = true
        suggestion.contentHorizontalAlignment = .leading
        suggestion.titleLabel?.lineBreakMode = .byTruncatingMiddle
        let height = suggestion.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        height.priority = .defaultHigh
        height.isActive = true
        suggestion.addTarget(self, action: #selector(useSuggestion), for: .touchUpInside)
        configureFolder()
        if case .comparison(.some) = contents { fields.insertArrangedSubview(versions, at: 1) }
        fields.axis = .vertical
        fields.spacing = 14
        form.isAccessibilityElement = false
        help.textColor = .secondaryLabel
        for label in [problem, help] {
            label.font = .preferredFont(forTextStyle: .subheadline)
            label.adjustsFontForContentSizeCategory = true
            label.numberOfLines = 0
        }
        updateAccessibleFields()
        updateName()
        suggest(afterConflict: false)
    }

    private func configureFolder() {
        let fullPath = directory.isEmpty ? files.cwd : CheckoutPath.clipboardPaths(directory, in: files.cwd)?.full
            ?? (files.cwd as NSString).appendingPathComponent(directory)
        var config = path.configuration ?? .plain()
        config.titleLineBreakMode = .byWordWrapping
        config.subtitle = visibleApprovalText(fullPath)
        config.subtitleLineBreakMode = .byWordWrapping
        config.image = UIImage(systemName: "folder")
        config.imagePadding = 8
        config.contentInsets = .zero
        path.configuration = config
        path.contentHorizontalAlignment = .leading
        path.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        path.menu = UIMenu(children: [
            UIAction(title: String(localized: "Copy full path"), image: UIImage(systemName: "doc.on.doc")) { _ in
                UIPasteboard.general.string = fullPath
            }
        ])
        path.showsMenuAsPrimaryAction = true
        path.accessibilityValue = config.subtitle
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { 1 }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        form
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        String(localized: "File name")
    }

    private var selectedResult: String? {
        guard case let .comparison(result) = contents, versions.selectedSegmentIndex == 0 else { return nil }
        return result
    }

    private func updateHelp() {
        if case .draft = contents {
            help.text = String(localized: "The original and your draft stay unchanged.")
        } else {
            help.text = selectedResult == nil
                ? String(localized: "Copies your draft without the comparison choices. The original file and your draft stay unchanged.")
                : String(localized: "Copies the result with your choices. The original file and your draft stay unchanged.")
        }
        help.text?.append(" " + String(localized: "The copy stays in this folder and can appear in Changes."))
    }

    @objc private func versionChanged() {
        updateHelp()
        resizeForm()
    }

    @objc private func beginEditingName() {
        if problem.isHidden { lookup?.cancel() }
    }

    @objc private func nameChanged() {
        base = name.text ?? ""
        updateName()
    }

    private func updateName() {
        lookup?.cancel()
        let value = name.text ?? ""
        let valid = CopyName.valid(value)
        navigationItem.rightBarButtonItem?.isEnabled = valid
        let error = valid || value.isEmpty ? nil : String(localized: "Enter a file name without a path.")
        guard problem.text != error || !suggestion.isHidden else { return }
        problem.text = error
        problem.isHidden = error == nil
        suggestion.isHidden = true
        suggestion.setTitle(nil, for: .normal)
        resizeForm()
    }

    // Listings can be partial or stale. Only the host's exclusive create decides.
    private func suggest(afterConflict: Bool) {
        lookup?.cancel()
        lookup = Task { [weak self, files, directory] in
            let list = try? await files.list(directory: directory, query: "", contents: false)
            guard !Task.isCancelled, let self, navigationController?.topViewController === self else { return }
            if let list {
                occupied.formUnion(list.entries.map { ($0.path as NSString).lastPathComponent.lowercased() })
            }
            let next = CopyName.available(base, excluding: occupied)
            if afterConflict {
                suggestion.setTitle(String(localized: "Use \(next)"), for: .normal)
                suggestion.isHidden = false
                resizeForm()
                UIAccessibility.post(notification: .layoutChanged, argument: suggestion)
            } else if !name.isFirstResponder {
                name.text = next
                updateName()
            }
        }
    }

    @objc private func useSuggestion() {
        name.text = CopyName.available(base, excluding: occupied)
        updateName()
    }

    @objc private func submit() {
        guard name.isEnabled, let value = name.text, CopyName.valid(value),
              navigationController?.topViewController === self else { return }
        lookup?.cancel()
        if !suggestion.isHidden { updateName() }
        name.isEnabled = false
        versions.isEnabled = false
        navigationItem.rightBarButtonItem?.isEnabled = false
        Task { [weak self, create, selectedResult] in
            let result = await create(value, selectedResult)
            guard let self else { return }
            name.isEnabled = true
            versions.isEnabled = true
            navigationItem.rightBarButtonItem?.isEnabled = true
            guard let navigationController, navigationController.topViewController === self else { return }
            switch result {
            case .success(let preview):
                navigationController.setViewControllers(navigationController.viewControllers.dropLast() + [preview], animated: true)
            case .failure(.occupied):
                occupied.insert(value.lowercased())
                showProblem(String(localized: "That name is taken. Choose a different name."))
                suggest(afterConflict: true)
            case .failure(.message(let message)):
                showProblem(message)
            }
        }
    }

    private func showProblem(_ message: String) {
        problem.text = message
        problem.isHidden = false
        resizeForm()
        if view.window != nil { UIAccessibility.post(notification: .announcement, argument: message) }
    }
}

private enum CopyName {
    static func valid(_ value: String) -> Bool {
        !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && value != "." && value != ".."
            && value.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "/\\:"))) == nil
    }

    static func available(_ base: String, excluding occupied: Set<String>) -> String {
        let path = base as NSString
        let suffix = path.pathExtension.isEmpty ? "" : "." + path.pathExtension
        var candidate = base
        var number = 2
        while occupied.contains(candidate.lowercased()) {
            candidate = "\(path.deletingPathExtension)-\(number)\(suffix)"
            number += 1
        }
        return candidate
    }
}
