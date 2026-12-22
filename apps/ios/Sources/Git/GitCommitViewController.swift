import UIKit

enum GitCommitOperation: String {
    case commit
    case push = "commit_push"
    case request = "commit_push_pr"

    var title: String {
        switch self {
        case .commit: String(localized: "Commit")
        case .push: String(localized: "Commit and push")
        case .request: String(localized: "Commit, push and open pull request")
        }
    }
}

struct GitCommitFile: Equatable {
    let path: String
    var insertions = 0
    var deletions = 0

    init?(_ file: JSON) {
        guard let path = file["path"].string else { return nil }
        self.path = path
        insertions = file["insertions"].int ?? 0
        deletions = file["deletions"].int ?? 0
    }
}

struct GitCommitDraft {
    let message: String
    /// Kept as bytes. Git can distinguish names that compare equal as Swift strings.
    let excluded: Set<Data>
    let paths: [String]
    var newBranch: Bool

    /// The host commits everything when no files are named.
    var filePaths: JSON? { excluded.isEmpty ? nil : .array(paths.map(JSON.string)) }
}

final class GitCommitViewController: UITableViewController, UITextViewDelegate {
    private let destination: String
    private let files: [GitCommitFile]
    private let operation: GitCommitOperation
    private let canCreateBranch: Bool
    private let submit: (GitCommitDraft) -> Void
    private var excluded: Set<Data>
    private let message = PlainReadingTextView(frame: .zero, textContainer: nil)
    private let createBranch = UISwitch()

    init(destination: String, branch: String?, files: [GitCommitFile], operation: GitCommitOperation, isDefault: Bool,
         canCreateBranch: Bool, draft: GitCommitDraft?, submit: @escaping (GitCommitDraft) -> Void) {
        self.destination = destination
        self.files = files
        self.operation = operation
        self.canCreateBranch = canCreateBranch
        self.submit = submit
        excluded = (draft?.excluded ?? []).intersection(files.map { Data($0.path.utf8) })
        super.init(style: .insetGrouped)
        title = branch ?? String(localized: "Detached HEAD")
        message.text = draft?.message
        // A pull request needs a branch of its own.
        let needsBranch = isDefault && operation == .request
        createBranch.isOn = canCreateBranch && (needsBranch || (draft?.newBranch ?? isDefault))
        createBranch.isEnabled = !needsBranch
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    var draft: GitCommitDraft {
        GitCommitDraft(message: message.text.trimmingCharacters(in: .whitespacesAndNewlines), excluded: excluded,
                       paths: files.map(\.path).filter { !excluded.contains(Data($0.utf8)) }, newBranch: createBranch.isOn)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.setCheckoutSubtitle(destination)
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(primaryAction: UIAction(title: String(localized: "Commit")) { [weak self] _ in
            guard let self else { return }
            let draft = draft
            dismiss(animated: true) { [submit] in submit(draft) }
        })
        navigationItem.rightBarButtonItem?.style = .done
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "file")
        message.accessibilityLabel = String(localized: "Commit message")
        message.delegate = self
        message.autocapitalizationType = .none
        message.backgroundColor = .clear
        message.smartQuotesType = .no
        message.smartDashesType = .no
        message.translatesAutoresizingMaskIntoConstraints = false
        message.heightAnchor.constraint(equalToConstant: 88).isActive = true
        updateSubmit()
    }

    private func updateSubmit() {
        navigationItem.rightBarButtonItem?.isEnabled = excluded.count < files.count
    }

    func textViewDidBeginEditing(_ textView: UITextView) {
        tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .none, animated: true)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? (canCreateBranch ? 2 : 1) : files.count + 1
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        section == 0 ? operation.title : String(localized: "Working files")
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        section == 0 ? String(localized: "Leave the message blank to generate it with your configured model.") : nil
    }

    private static func counts(_ added: Int, _ removed: Int) -> String? {
        added == 0 && removed == 0 ? nil : "+\(added.formatted())  −\(removed.formatted())"
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if indexPath.section == 0 {
            let cell = UITableViewCell()
            cell.selectionStyle = .none
            if indexPath.row == 1 {
                var config = UIListContentConfiguration.cell()
                config.text = String(localized: "Create a new branch")
                cell.contentConfiguration = config
                cell.accessoryView = createBranch
                createBranch.accessibilityLabel = config.text
                return cell
            }
            cell.contentView.addSubview(message)
            let guide = cell.contentView.layoutMarginsGuide
            NSLayoutConstraint.activate([
                message.topAnchor.constraint(equalTo: guide.topAnchor),
                message.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
                message.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
                message.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
            ])
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "file", for: indexPath)
        var config = UIListContentConfiguration.valueCell()
        cell.accessoryType = .none
        cell.accessibilityTraits = .button
        if indexPath.row == 0 {
            let included = files.filter { !excluded.contains(Data($0.path.utf8)) }
            config.text = excluded.isEmpty ? String(localized: "Deselect all") : String(localized: "Select all")
            config.textProperties.color = view.tintColor
            config.secondaryText = ["\(included.count.formatted()) / \(files.count.formatted())",
                                    Self.counts(included.reduce(0) { $0 + $1.insertions }, included.reduce(0) { $0 + $1.deletions })]
                .compactMap { $0 }.joined(separator: "   ")
        } else {
            let file = files[indexPath.row - 1]
            config.text = visibleApprovalText(file.path)
            config.textProperties.lineBreakMode = .byTruncatingMiddle
            config.secondaryText = Self.counts(file.insertions, file.deletions)
            if !excluded.contains(Data(file.path.utf8)) {
                cell.accessoryType = .checkmark
                cell.accessibilityTraits.insert(.selected)
            }
        }
        cell.contentConfiguration = config
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.section == 0 {
            if indexPath.row == 0 { message.becomeFirstResponder() }
            else if createBranch.isEnabled { createBranch.setOn(!createBranch.isOn, animated: true) }
            return
        }
        if indexPath.row == 0 {
            excluded = excluded.isEmpty ? Set(files.map { Data($0.path.utf8) }) : []
            tableView.reloadSections([1], with: .none)
        } else {
            let key = Data(files[indexPath.row - 1].path.utf8)
            if excluded.remove(key) == nil { excluded.insert(key) }
            tableView.reloadRows(at: [indexPath, IndexPath(row: 0, section: 1)], with: .none)
        }
        updateSubmit()
    }
}
