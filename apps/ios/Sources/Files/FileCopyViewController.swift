import UIKit

// Keep the destination and any name conflict in the file pane, including across a fold.
final class FileCopyViewController: UITableViewController {
    private let name = ProjectField()
    private let folder: String
    private let create: (String) async -> String?
    private let problem = UILabel()

    init(filename: String, folder: String, create: @escaping (String) async -> String?) {
        self.folder = folder
        self.create = create
        super.init(style: .plain)
        title = String(localized: "Save a Copy")
        name.text = filename + ".copy.txt"
        name.accessibilityLabel = String(localized: "File name")
        name.borderStyle = .roundedRect
        name.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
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
        let stack = UIStackView(arrangedSubviews: [name, problem, path, help])
        stack.axis = .vertical
        stack.spacing = 14
        return ProjectFormCell(stack)
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        String(localized: "File name")
    }

    @objc private func nameChanged() {
        guard !problem.isHidden else { return }
        problem.isHidden = true
        tableView.performBatchUpdates(nil)
    }

    @objc private func submit() {
        guard name.isEnabled, let value = name.text else { return }
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, value != ".", value != "..",
              value.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "/\\:"))) == nil else {
            showProblem(String(localized: "Enter a file name without a path."))
            return
        }
        name.isEnabled = false
        navigationItem.rightBarButtonItem?.isEnabled = false
        Task {
            let issue = await create(value)
            name.isEnabled = true
            navigationItem.rightBarButtonItem?.isEnabled = true
            if let issue { showProblem(issue) }
            else if navigationController?.topViewController === self { navigationController?.popViewController(animated: true) }
        }
    }

    private func showProblem(_ message: String) {
        problem.text = message
        problem.isHidden = false
        tableView.performBatchUpdates(nil)
        UIAccessibility.post(notification: .announcement, argument: message)
    }
}
