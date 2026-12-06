import UIKit

// Keep the destination and any name conflict in the file pane, including across a fold.
final class FileCopyViewController: UITableViewController {
    enum Failure: Error {
        case occupied
        case message(String)
    }

    private let name = ProjectField()
    private let folder: String
    private let files: WorkspaceFiles
    private let directory: String
    private let create: (String) async -> Result<SourceFileViewController, Failure>
    private let problem = UILabel()
    private let suggestion = UIButton(type: .system)
    private var base: String
    private var occupied = Set<String>()
    private var lookup: Task<Void, Never>?

    init(filename: String, folder: String, files: WorkspaceFiles, directory: String,
         create: @escaping (String) async -> Result<SourceFileViewController, Failure>) {
        self.folder = folder
        self.files = files
        self.directory = directory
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
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .interactive
        tableView.separatorStyle = .none
        problem.isHidden = true
        problem.textColor = .systemOrange
        suggestion.isHidden = true
        suggestion.contentHorizontalAlignment = .leading
        suggestion.titleLabel?.lineBreakMode = .byTruncatingMiddle
        let height = suggestion.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        height.priority = .defaultHigh
        height.isActive = true
        suggestion.addTarget(self, action: #selector(useSuggestion), for: .touchUpInside)
        updateName()
        suggest(afterConflict: false)
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { 1 }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let path = UILabel()
        path.text = folder
        let help = UILabel()
        help.textColor = .secondaryLabel
        help.text = String(localized: "Choose a new name in this folder. The original file and your draft will stay unchanged.")
        for label in [problem, path, help] {
            label.font = .preferredFont(forTextStyle: .subheadline)
            label.adjustsFontForContentSizeCategory = true
            label.numberOfLines = 0
        }
        let stack = UIStackView(arrangedSubviews: [name, problem, suggestion, path, help])
        stack.axis = .vertical
        stack.spacing = 14
        let cell = ProjectFormCell(stack)
        cell.isAccessibilityElement = false
        cell.accessibilityElements = stack.arrangedSubviews
        return cell
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        String(localized: "File name")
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
        tableView.performBatchUpdates(nil)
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
                tableView.performBatchUpdates(nil)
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
        suggestion.isHidden = true
        name.isEnabled = false
        navigationItem.rightBarButtonItem?.isEnabled = false
        Task { [weak self, create] in
            let result = await create(value)
            guard let self else { return }
            name.isEnabled = true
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
        tableView.performBatchUpdates(nil)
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
