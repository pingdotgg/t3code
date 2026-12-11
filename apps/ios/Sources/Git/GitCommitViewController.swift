import UIKit

enum GitCommitAction: String {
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

struct GitCommitDraft {
    let message: String
    let paths: [String]
    let allFilesListed: Bool
    let newBranch: Bool
}

final class GitCommitViewController: UITableViewController {
    private let destination: String
    private let branch: String?
    private let paths: [String]
    private let action: GitCommitAction
    private let canCreateBranch: Bool
    private let isDefault: Bool
    private let submit: (GitCommitDraft) -> Void
    private var included: IndexSet
    private let message = PlainReadingTextView(frame: .zero, textContainer: nil)
    private let createBranch = UISwitch()

    init(
        destination: String, branch: String?, paths: [String], action: GitCommitAction, isDefault: Bool, canCreateBranch: Bool,
        draft: GitCommitDraft?, submit: @escaping (GitCommitDraft) -> Void
    ) {
        self.destination = destination
        self.branch = branch
        self.paths = paths
        self.action = action
        self.isDefault = isDefault
        self.canCreateBranch = canCreateBranch
        self.submit = submit
        if let draft {
            // Git can distinguish names that compare equal as Swift strings.
            let selected = Set(draft.paths.map { Data($0.utf8) })
            included = IndexSet(paths.indices.filter { selected.contains(Data(paths[$0].utf8)) })
        } else {
            included = IndexSet(integersIn: paths.indices)
        }
        super.init(style: .insetGrouped)
        message.text = draft?.message
        let needsBranch = isDefault && action == .request
        createBranch.isOn = canCreateBranch && (needsBranch || (draft?.newBranch ?? isDefault))
        createBranch.isEnabled = !needsBranch
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = branch ?? "HEAD"
        if #available(iOS 26, *) { navigationItem.subtitle = destination }
        else { navigationItem.prompt = destination }
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .cancel,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            primaryAction: UIAction(title: String(localized: "Next")) { [weak self] _ in
                self?.confirm()
            })
        navigationItem.rightBarButtonItem?.isEnabled = !included.isEmpty
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .interactive
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "file")
        message.accessibilityLabel = String(localized: "Commit message")
        message.autocapitalizationType = .none
        message.backgroundColor = .clear
        message.smartQuotesType = .no
        message.smartDashesType = .no
        message.translatesAutoresizingMaskIntoConstraints = false
        message.heightAnchor.constraint(equalToConstant: 88).isActive = true
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? (canCreateBranch ? 2 : 1) : paths.count + 1
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        section == 0 ? String(localized: "Commit message") : String(localized: "Files to commit")
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        section == 0 ? String(localized: "Leave the message blank to generate it with your configured model.") : nil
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
        var config = UIListContentConfiguration.cell()
        cell.accessoryType = .none
        cell.accessibilityTraits = .button
        if indexPath.row == 0 {
            config.text = included.count == paths.count ? String(localized: "Deselect all") : String(localized: "Select all")
            config.textProperties.color = view.tintColor
        } else {
            let path = paths[indexPath.row - 1]
            config.text = visibleApprovalText(path)
            config.textProperties.lineBreakMode = .byTruncatingMiddle
            if included.contains(indexPath.row - 1) {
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
            if indexPath.row == 0 {
                message.becomeFirstResponder()
            } else if createBranch.isEnabled {
                createBranch.setOn(!createBranch.isOn, animated: true)
            }
            return
        }
        if indexPath.row == 0 {
            included = included.count == paths.count ? [] : IndexSet(integersIn: paths.indices)
            tableView.reloadSections([1], with: .none)
        } else {
            let index = indexPath.row - 1
            if included.contains(index) { included.remove(index) }
            else { included.insert(index) }
            tableView.reloadRows(at: [indexPath, IndexPath(row: 0, section: 1)], with: .none)
        }
        navigationItem.rightBarButtonItem?.isEnabled = !included.isEmpty
    }

    var draft: GitCommitDraft {
        GitCommitDraft(
            message: message.text.trimmingCharacters(in: .whitespacesAndNewlines),
            paths: included.map { paths[$0] }, allFilesListed: included.count == paths.count, newBranch: createBranch.isOn)
    }

    private func confirm() {
        message.resignFirstResponder()
        let draft = self.draft
        guard !draft.paths.isEmpty else { return }
        let name = visibleApprovalText(branch ?? "HEAD")
        let target =
            draft.newBranch
            ? String(localized: "Create a branch from \(name).")
            : isDefault ? String(localized: "This changes the default branch \(name).") : String(localized: "Use \(name).")
        let scope = String(localized: "Include changes in the selected files (\(draft.paths.count)).")
        let alert = paneAlert(title: action.title, message: [destination, target, scope].joined(separator: "\n"))
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(
            UIAlertAction(title: String(localized: "Continue"), style: .default) { [weak self] _ in
                guard let self else { return }
                navigationController?.presentingViewController?.dismiss(animated: true) { [submit] in submit(draft) }
            })
        present(alert, animated: true)
    }
}
