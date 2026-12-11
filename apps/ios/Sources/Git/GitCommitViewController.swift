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
    struct Changed: Error {}
    enum Patch { case proposed, staged }

    let path: String
    let version: String?
    var replacesStaged: Bool?

    static func checked(_ response: JSON) throws -> [Self] {
        let incomplete = RPCError(String(localized: "Couldn’t list all files. Refresh Changes and try again."))
        guard let items = response["files"].array else { throw incomplete }
        var paths = Set<Data>()
        return try items.map { item in
            guard let path = item["path"].string, !path.isEmpty, !path.hasSuffix("/"),
                  paths.insert(Data(path.utf8)).inserted,
                  let version = item["version"].string, version.utf8.count == 64 else { throw incomplete }
            return Self(path: path, version: version, replacesStaged: item["replacesStaged"].bool)
        }
    }

    func patch(_ kind: Patch, rpc: RPCClient, cwd: String, socket: Int) async throws -> [GitPatch] {
        let response = try await rpc.call("git.getCommitFiles", [
            "cwd": .string(cwd), "filePaths": [.string(path)], "includePatch": kind == .staged ? "staged" : true,
        ], on: socket)
        let files = try Self.checked(response)
        guard files.count == 1, files[0].path.utf8.elementsEqual(path.utf8),
              files[0].version == version, files[0].replacesStaged == replacesStaged,
              let patch = response["patch"].string else {
            throw Changed()
        }
        return GitPatch.parse(patch, fallback: path, partial: response["truncated"] == true)
    }
}

struct GitCommitDraft {
    let message: String
    let files: [GitCommitFile]
    let allFilesListed: Bool
    var newBranch: Bool
    var replaceStaged = false

    var filePaths: JSON {
        if files.allSatisfy({ $0.version == nil }) { return .array(files.map { .string($0.path) }) }
        return ["reviewed": .array(files.map { file in
            var item: JSON = ["path": .string(file.path), "version": file.version.map(JSON.string) ?? .null]
            if replaceStaged, file.replacesStaged == true { item["replacesStaged"] = true }
            return item
        })]
    }
}

final class GitCommitViewController: UITableViewController {
    private let destination: String
    private(set) var branch: String?
    private var files: [GitCommitFile]
    var preview: ((GitCommitFile, GitCommitFile.Patch) -> GitDiffViewController)?
    var onStale: ((GitCommitDraft) -> Void)?
    var reloadFiles: ((String?) async throws -> [GitCommitFile])?
    private let action: GitCommitAction
    private let canCreateBranch: Bool
    private var isDefault: Bool
    private let submit: (GitCommitDraft, GitCommitViewController) -> Void
    private var included = IndexSet()
    private var updated: Set<Data> = []
    private weak var review: SettingsList?
    private var busy = false
    private var needsReview = false
    private let message = PlainReadingTextView(frame: .zero, textContainer: nil)
    private let createBranch = UISwitch()

    init(
        destination: String, branch: String?, files: [GitCommitFile], action: GitCommitAction, isDefault: Bool, canCreateBranch: Bool,
        draft: GitCommitDraft?, submit: @escaping (GitCommitDraft, GitCommitViewController) -> Void
    ) {
        self.destination = destination
        self.branch = branch
        self.files = files
        self.action = action
        self.isDefault = isDefault
        self.canCreateBranch = canCreateBranch
        self.submit = submit
        super.init(style: .insetGrouped)
        restoreSelection(draft)
        message.text = draft?.message
        let needsBranch = isDefault && action == .request
        createBranch.isOn = canCreateBranch && (needsBranch || (draft?.newBranch ?? isDefault))
        createBranch.isEnabled = !needsBranch
    }

    private func restoreSelection(_ draft: GitCommitDraft?) {
        updated.removeAll()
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
        section == 0 ? (canCreateBranch ? 2 : 1) : files.isEmpty ? 0 : files.count + 1
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        if section == 1, files.isEmpty { return String(localized: "No changes to show") }
        return section == 0 ? String(localized: "Commit message") : String(localized: "Files to commit")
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
            let file = files[indexPath.row - 1]
            let path = file.path
            config.text = visibleApprovalText(path)
            if file.replacesStaged == true || updated.contains(Data(path.utf8)) {
                config.secondaryText = file.replacesStaged == true ? String(localized: "Separate staged changes") : String(localized: "Updated")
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

    // Branch creation can finish before a concurrent edit stops the commit.
    func createdBranch(_ name: String) {
        branch = name
        title = name
        isDefault = false
        createBranch.isOn = false
        createBranch.isEnabled = true
    }

    private func confirm() {
        message.resignFirstResponder()
        let draft = self.draft
        guard !busy, !draft.files.isEmpty, let nav = navigationController, nav.topViewController === self else { return }
        let page = SettingsList(style: .insetGrouped)
        review = page
        page.title = String(localized: "Review changes")
        page.navigationItem.backButtonDisplayMode = .minimal
        showReview(page, in: nav)
        nav.pushViewController(page, animated: true)
    }

    private func showReview(_ page: SettingsList, in nav: UINavigationController, replaceStaged: Bool = false) {
        var draft = self.draft
        draft.replaceStaged = replaceStaged
        page.navigationItem.leftBarButtonItem = UIBarButtonItem(title: String(localized: "Cancel"), primaryAction: UIAction {
            [weak nav] _ in nav?.popViewController(animated: true)
        })
        let name = visibleApprovalText(branch ?? "HEAD")
        let target =
            draft.newBranch
            ? String(localized: "Create a branch from \(name).")
            : isDefault ? String(localized: "This changes the default branch \(name).") : String(localized: "Use \(name).")
        let summary = draft.message.isEmpty ? String(localized: "Generate a message with your configured model.") : visibleApprovalText(draft.message)
        let details = SettingsList.Section(nil, [.init(destination, detail: target), .init(summary)])
        if needsReview {
            page.navigationItem.leftBarButtonItem?.isEnabled = !busy
            let retry = busy
                ? SettingsList.Row(String(localized: "Reading repository…"), color: .secondaryLabel)
                : SettingsList.Row(String(localized: "Review updated files"), color: .tintColor) { [weak self] in self?.reloadSelection() }
            page.sections = [
                .init(nil, [
                    .init(String(localized: "Selected files changed"), detail: String(localized: "Nothing was committed. Your message and selection are saved."),
                          symbol: "exclamationmark.triangle", color: .systemOrange),
                    retry,
                ]),
                details,
            ]
            page.tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .top, animated: false)
            return
        }
        func fileRow(_ file: GitCommitFile, _ kind: GitCommitFile.Patch) -> SettingsList.Row {
            let path = visibleApprovalText(file.path)
            let detail = kind == .proposed && updated.contains(Data(file.path.utf8)) ? String(localized: "Updated") : nil
            guard let preview else { return SettingsList.Row(path, detail: detail) }
            return SettingsList.Row(path, detail: detail, accessory: .disclosure) { [weak nav, weak self] in
                guard let self, !busy else { return }
                let diff = preview(file, kind)
                diff.onVersionMismatch = { [weak self] in self?.selectionChanged() }
                nav?.pushViewController(diff, animated: true)
            }
        }
        let warning: String?
        if draft.files.first?.version == nil {
            warning = String(localized: "This host commits the latest file contents, even if they change after review.")
        } else if draft.files.contains(where: { $0.replacesStaged == nil }) {
            warning = String(localized: "This host may replace staged changes without warning. Check staging in Terminal or update the host.")
        } else { warning = nil }
        let rows = draft.files.map { fileRow($0, .proposed) }
        var sections: [SettingsList.Section] = [
            details,
            .init(String(localized: "Files to commit") + " (\(rows.count))", rows, footer: warning),
        ]
        let separate = draft.files.filter { $0.replacesStaged == true }
        if !separate.isEmpty {
            var staged = separate.map { fileRow($0, .staged) }
            staged.append(.init(String(localized: "Replace staged changes"), accessory: .toggle(replaceStaged) {
                [weak self, weak page, weak nav] value in
                guard let self, let page, let nav, !busy, !needsReview else { return }
                showReview(page, in: nav, replaceStaged: value)
            }))
            sections.append(.init(String(localized: "Staged changes"), staged,
                footer: String(localized: "Commit uses the working copies. To keep the staged changes, go back and deselect these files.")))
        }
        if !separate.isEmpty && !replaceStaged {
            sections.append(.init(nil, [.init(action.title, color: .tertiaryLabel)]))
        } else {
            sections.append(.init(nil, [.init(action.title, color: .tintColor) { [weak self, weak nav, weak page] in
                guard let self, !busy, !needsReview, let nav, let page, nav.topViewController === page, !nav.isBeingDismissed else { return }
                setBusy(true, on: page)
                page.navigationItem.leftBarButtonItem = UIBarButtonItem(title: String(localized: "Hide"), primaryAction: UIAction {
                    [weak nav] _ in nav?.dismiss(animated: true)
                })
                showProgress(String(localized: "Working…"))
                submit(draft, self)
            }]))
        }
        page.sections = sections
    }

    func showProgress(_ label: String) {
        guard busy, let review, let last = review.sections.indices.last else { return }
        review.sections[last] = .init(nil, [.init(label, color: .secondaryLabel)])
    }

    private func setBusy(_ value: Bool, on page: SettingsList) {
        busy = value
        navigationController?.interactivePopGestureRecognizer?.isEnabled = !value
        navigationItem.rightBarButtonItem?.isEnabled = !value && !included.isEmpty
        page.navigationItem.leftBarButtonItem?.isEnabled = !value
        page.tableView.isUserInteractionEnabled = !value
    }

    func selectionChanged() {
        if !busy { onStale?(draft) }
        needsReview = true
        guard let nav = navigationController, let review else { return }
        setBusy(false, on: review)
        showReview(review, in: nav)
        guard let diff = nav.topViewController as? GitDiffViewController else { return }
        // A local host can reject the version before UIKit finishes pushing the patch.
        let reveal = { [weak nav, weak diff, weak review] in
            guard let nav, let diff, let review, nav.topViewController === diff else { return }
            nav.popToViewController(review, animated: true)
        }
        if nav.transitionCoordinator?.animate(alongsideTransition: nil, completion: { _ in reveal() }) != true { reveal() }
    }

    private func reloadSelection() {
        guard needsReview, !busy, let reloadFiles, let review, let nav = navigationController else { return }
        let previous = draft
        setBusy(true, on: review)
        showReview(review, in: nav)
        Task { [weak self, weak nav, weak review, branch] in
            let response: Result<[GitCommitFile], Error>
            do { response = .success(try await reloadFiles(branch)) }
            catch { response = .failure(error) }
            guard let self, let nav, let review else { return }
            setBusy(false, on: review)
            guard nav.topViewController === review else { return }
            switch response {
            case .success(let files):
                self.files = files
                restoreSelection(previous)
                needsReview = false
                tableView.reloadData()
                navigationItem.rightBarButtonItem?.isEnabled = !included.isEmpty
                if included.count == previous.files.count { showReview(review, in: nav) }
                else { nav.popToViewController(self, animated: true) }
            case .failure(let error):
                showReview(review, in: nav)
                review.reportFailure(error)
            }
        }
    }
}
