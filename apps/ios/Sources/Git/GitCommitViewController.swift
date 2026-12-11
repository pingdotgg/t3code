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

struct GitCommitFile: Sendable {
    let path: String
    let version: String?

    static func checked(_ response: JSON) throws -> [Self] {
        let incomplete = RPCError(String(localized: "Couldn’t list all files. Refresh Changes and try again."))
        guard let items = response["files"].array else { throw incomplete }
        var paths = Set<Data>()
        return try items.map { item in
            guard let path = item["path"].string, !path.isEmpty, !path.hasSuffix("/"),
                  paths.insert(Data(path.utf8)).inserted,
                  let version = item["version"].string, version.utf8.count == 64 else { throw incomplete }
            return Self(path: path, version: version)
        }
    }

    func patch(rpc: RPCClient, cwd: String) async throws -> [GitPatch] {
        let response = try await rpc.call("git.getCommitFiles", [
            "cwd": .string(cwd), "filePaths": [.string(path)], "includePatch": true,
        ])
        let files = try Self.checked(response)
        guard files.count == 1, files[0].path.utf8.elementsEqual(path.utf8),
              files[0].version == version, let patch = response["patch"].string else {
            throw RPCError(String(localized: "The file changed. Open Changes to review it again."))
        }
        return GitPatch.parse(patch, fallback: path, partial: response["truncated"] == true)
    }
}

struct GitCommitDraft {
    let message: String
    let files: [GitCommitFile]
    let allFilesListed: Bool
    var newBranch: Bool

    var filePaths: JSON {
        if files.allSatisfy({ $0.version == nil }) { return .array(files.map { .string($0.path) }) }
        return ["reviewed": .array(files.map { ["path": .string($0.path), "version": $0.version.map(JSON.string) ?? .null] })]
    }
}

final class GitCommitViewController: UITableViewController {
    private let destination: String
    private let branch: String?
    private let files: [GitCommitFile]
    var preview: ((GitCommitFile) -> GitDiffViewController)?
    private let action: GitCommitAction
    private let canCreateBranch: Bool
    private let isDefault: Bool
    private let submit: (GitCommitDraft) -> Void
    private var included: IndexSet
    private var updated: Set<Data> = []
    private let message = PlainReadingTextView(frame: .zero, textContainer: nil)
    private let createBranch = UISwitch()

    init(
        destination: String, branch: String?, files: [GitCommitFile], action: GitCommitAction, isDefault: Bool, canCreateBranch: Bool,
        draft: GitCommitDraft?, submit: @escaping (GitCommitDraft) -> Void
    ) {
        self.destination = destination
        self.branch = branch
        self.files = files
        self.action = action
        self.isDefault = isDefault
        self.canCreateBranch = canCreateBranch
        self.submit = submit
        if let draft {
            // Git can distinguish names that compare equal as Swift strings.
            let selected = Dictionary(draft.files.map { (Data($0.path.utf8), $0) }, uniquingKeysWith: { first, _ in first })
            included = IndexSet(files.indices.filter { selected[Data(files[$0].path.utf8)] != nil })
            for file in files {
                let key = Data(file.path.utf8)
                if let prior = selected[key], prior.version != file.version { updated.insert(key) }
            }
        } else {
            included = IndexSet(integersIn: files.indices)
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
        section == 0 ? (canCreateBranch ? 2 : 1) : files.count + 1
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
            config.text = included.count == files.count ? String(localized: "Deselect all") : String(localized: "Select all")
            config.textProperties.color = view.tintColor
        } else {
            let path = files[indexPath.row - 1].path
            config.text = visibleApprovalText(path)
            if !updated.isEmpty, updated.contains(Data(path.utf8)) {
                config.secondaryText = String(localized: "Updated")
                config.secondaryTextProperties.color = .systemOrange
            }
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
            included = included.count == files.count ? [] : IndexSet(integersIn: files.indices)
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
            files: included.map { files[$0] }, allFilesListed: included.count == files.count, newBranch: createBranch.isOn)
    }

    private func confirm() {
        message.resignFirstResponder()
        let draft = self.draft
        guard !draft.files.isEmpty, let nav = navigationController, nav.topViewController === self else { return }
        let name = visibleApprovalText(branch ?? "HEAD")
        let target =
            draft.newBranch
            ? String(localized: "Create a branch from \(name).")
            : isDefault ? String(localized: "This changes the default branch \(name).") : String(localized: "Use \(name).")
        let page = SettingsList(style: .insetGrouped)
        page.title = String(localized: "Review changes")
        page.navigationItem.backButtonDisplayMode = .minimal
        page.navigationItem.leftBarButtonItem = UIBarButtonItem(title: String(localized: "Cancel"), primaryAction: UIAction {
            [weak nav] _ in nav?.popViewController(animated: true)
        })
        let rows = draft.files.map { file in
            let path = visibleApprovalText(file.path)
            guard let preview else { return SettingsList.Row(path) }
            let detail = updated.contains(Data(file.path.utf8)) ? String(localized: "Updated") : nil
            return SettingsList.Row(path, detail: detail, accessory: .disclosure) { [weak nav] in
                nav?.pushViewController(preview(file), animated: true)
            }
        }
        let warning = draft.files.first?.version == nil
            ? String(localized: "This host commits the latest file contents, even if they change after review.") : nil
        let summary = draft.message.isEmpty ? String(localized: "Generate a message with your configured model.") : visibleApprovalText(draft.message)
        page.sections = [
            .init(nil, [.init(destination, detail: target), .init(summary)]),
            .init(String(localized: "Files to commit") + " (\(rows.count))", rows, footer: warning),
            .init(nil, [.init(action.title, color: .tintColor) { [weak nav, weak page, submit] in
                guard let nav, nav.topViewController === page, !nav.isBeingDismissed else { return }
                nav.dismiss(animated: true) { submit(draft) }
            }]),
        ]
        nav.pushViewController(page, animated: true)
    }
}
