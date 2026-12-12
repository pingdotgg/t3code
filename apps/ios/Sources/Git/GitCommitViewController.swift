import UIKit

struct GitCommitAction {
    enum Operation: String {
        case commit
        case push = "commit_push"
        case request = "commit_push_pr"
    }

    let operation: Operation
    var stagedOnly = false
    static let commit = Self(operation: .commit)
    static let staged = Self(operation: .commit, stagedOnly: true)

    var title: String {
        switch operation {
        case .commit: stagedOnly ? String(localized: "Commit staged changes") : String(localized: "Commit working files")
        case .push: String(localized: "Commit and push")
        case .request: String(localized: "Commit, push and open pull request")
        }
    }

    var fileHeading: String {
        stagedOnly ? String(localized: "Staged changes") : String(localized: "Working files")
    }

    func paths(_ files: [String]) -> JSON {
        let paths = JSON.array(files.map(JSON.string))
        return stagedOnly ? ["staged": paths] : paths
    }
}

struct GitCommitFile: Sendable {
    struct Changed: Error {}
    enum Patch { case proposed, staged }

    let path: String
    let version: String?
    var replacesStaged: Bool?
    var insertions: Int?
    var deletions: Int?
    // Only an opened, version-checked patch has a coverage record.
    var coverage: [Patch: GitPatch.Coverage] = [:]

    var counts: String? {
        guard let insertions, let deletions, insertions > 0 || deletions > 0 else { return nil }
        return "+\(insertions.formatted())  −\(deletions.formatted())"
    }

    static func checked(_ response: JSON) throws -> [Self] {
        let incomplete = RPCError(String(localized: "Couldn’t list all files. Refresh Changes and try again."))
        guard let items = response["files"].array else { throw incomplete }
        var paths = Set<Data>()
        return try items.map { item in
            guard let path = item["path"].string, !path.isEmpty, !path.hasSuffix("/"),
                  paths.insert(Data(path.utf8)).inserted,
                  let version = item["version"].string, version.utf8.count == 64 else { throw incomplete }
            return Self(path: path, version: version, replacesStaged: item["replacesStaged"].bool,
                        insertions: item["insertions"].int, deletions: item["deletions"].int)
        }
    }

    func patch(_ kind: Patch, action: GitCommitAction, rpc: RPCClient, cwd: String, socket: Int,
               expanded: Bool = false) async throws -> [GitPatch] {
        var input: JSON = [
            "cwd": .string(cwd), "filePaths": action.paths([path]), "includePatch": kind == .staged ? "staged" : true,
        ]
        if expanded { input["expandPatch"] = true }
        let response = try await rpc.call("git.getCommitFiles", input, on: socket)
        let files = try Self.checked(response)
        guard files.count == 1, files[0].path.utf8.elementsEqual(path.utf8),
              files[0].version == version, files[0].replacesStaged == replacesStaged,
              let patch = response["patch"].string else {
            throw Changed()
        }
        return GitPatch.parse(patch, fallback: path, partial: response["truncated"] == true,
                              canExpand: !expanded && response["canExpandPatch"] == true)
    }
}

struct GitStagingReview: Sendable {
    struct Change: Sendable {
        let stage: Bool
        let input: JSON

        var title: String { stage ? String(localized: "Stage file") : String(localized: "Unstage file") }
        var version: String { stage ? String(localized: "Working files") : String(localized: "Staged changes") }
    }

    let patches: [GitPatch]
    let change: Change?

    static func load(_ target: GitDiffBookmark, rpc: RPCClient, socket: Int) async throws -> Self {
        let path = target.path
        let cwd = target.directory
        func preview(_ action: GitCommitAction) async throws -> JSON {
            try await rpc.call("git.getCommitFiles", [
                "cwd": .string(cwd), "filePaths": action.paths([path]), "includePatch": true, "expandPatch": true,
            ], on: socket)
        }
        var response = try await preview(.commit)
        // A file restored to HEAD on disk can still have a unique copy in the index.
        let onlyStaged = response["files"].array?.isEmpty == true
        if onlyStaged { response = try await preview(.staged) }
        let files = try GitCommitFile.checked(response)
        guard files.count == 1, let file = files.first, file.path.utf8.elementsEqual(path.utf8),
              let version = file.version, let text = response["patch"].string else { throw GitCommitFile.Changed() }
        let patches = GitPatch.parse(text, fallback: path, partial: response["truncated"] == true)
        guard patches.count == 1, let patch = patches.first, patch.previousPath == nil,
              patch.path.utf8.elementsEqual(path.utf8) else { throw GitCommitFile.Changed() }
        if onlyStaged { return Self(patches: [patch], change: nil) }
        if file.replacesStaged == true {
            let staged = try await file.patch(.staged, action: .commit, rpc: rpc, cwd: cwd, socket: socket, expanded: true)
            guard staged.count == 1, staged[0].path.utf8.elementsEqual(path.utf8) else { throw GitCommitFile.Changed() }
            return Self(patches: staged + [patch], change: nil)
        }
        let action = response["files"].array?.first?["stagingAction"].string
        guard action == "unstage" || (action == "stage" && target.page != .staged) else { throw GitCommitFile.Changed() }
        let stage = action == "stage"
        return Self(patches: [patch], change: Change(stage: stage, input: [
            "cwd": .string(cwd), "path": .string(path), "version": .string(version),
            "expectedBranch": .string(target.branch), "staged": .bool(stage),
        ]))
    }
}

struct GitCommitDraft {
    let message: String
    let files: [GitCommitFile]
    let allFilesListed: Bool
    var newBranch: Bool
    var stagedOnly = false
    var replaceStaged = false
    var pushVersion: String?
    var suggestedBranch: String?

    var filePaths: JSON { selection(includeStagedDifferences: replaceStaged) }

    fileprivate func selection(includeStagedDifferences: Bool) -> JSON {
        if !stagedOnly && files.allSatisfy({ $0.version == nil }) { return .array(files.map { .string($0.path) }) }
        return [stagedOnly ? "staged" : "reviewed": .array(files.map { file in
            var item: JSON = ["path": .string(file.path), "version": file.version.map(JSON.string) ?? .null]
            if includeStagedDifferences, file.replacesStaged == true { item["replacesStaged"] = true }
            return item
        })]
    }
}

struct GitPushPreview {
    let version: String
    let branch: String
    let target: String
    let isDefaultBranch: Bool?
    let count: Int?
    let generatedMessage: String?
    let commits: [(sha: String, subject: String)]

    init(rpc: RPCClient, cwd: String, socket: Int, canRead: Bool, draft: GitCommitDraft? = nil,
         branch: String? = nil, projectID: String? = nil) async throws {
        var input: JSON = ["cwd": .string(cwd), "includeSubjects": .bool(canRead)]
        if let draft, draft.newBranch {
            input["featureBranch"] = true
            if draft.message.isEmpty {
                guard canRead, let branch else {
                    throw RPCError(String(localized: "Enter a commit message to name the new branch."))
                }
                // The writer reads the selected files only. Replacing any staged edits still
                // requires separate approval on the final review.
                var request: JSON = ["expectedBranch": .string(branch),
                                     "filePaths": draft.selection(includeStagedDifferences: true)]
                if let projectID { request["projectId"] = .string(projectID) }
                input["generateFor"] = request
            } else {
                input["commitMessage"] = .string(draft.message)
                if let name = draft.suggestedBranch { input["featureBranchName"] = .string(name) }
            }
        }
        try self.init(await rpc.call("git.previewPush", input, on: socket))
        if input["generateFor"] != .null, generatedMessage == nil {
            throw RPCError(String(localized: "Enter a commit message to name the new branch."))
        }
    }

    init(_ result: JSON) throws {
        let badTarget = RPCError(String(localized: "Couldn’t verify the push destination. Review Changes and try again."))
        guard let version = result["version"].string, version.utf8.count == 64,
              let branch = result["branch"].string, !branch.isEmpty,
              let remote = result["remoteName"].string, !remote.isEmpty,
              let name = result["branchName"].string, !name.isEmpty,
              let list = result["commits"].array else { throw badTarget }
        self.version = version
        generatedMessage = result["generatedMessage"].string
        self.branch = branch
        target = visibleApprovalText(remote + "/" + name)
        isDefaultBranch = result["isDefaultBranch"].bool
        count = result["outgoingCount"].int
        commits = try list.map {
            guard let sha = $0["sha"].string, [40, 64].contains(sha.utf8.count), sha.allSatisfy(\.isHexDigit),
                  let subject = $0["subject"].string else { throw badTarget }
            return (sha, visibleApprovalText(subject))
        }
    }

    @MainActor func section(open: @escaping (String, String) -> Void) -> SettingsList.Section {
        let note: String
        if let count {
            note = String(localized: "Outgoing commits since last fetch") + " · " + count.formatted()
        } else {
            note = String(localized: "No saved remote tip. This can publish the full branch history.")
        }
        let warning: String? = switch isDefaultBranch {
        case true: String(localized: "This updates the default branch on the remote.")
        case false: nil
        case nil: String(localized: "Remote default branch unknown.")
        }
        let detail = [warning, note].compactMap { $0 }.joined(separator: "\n")
        var rows = [SettingsList.Row(target, detail: detail, symbol: "arrow.up",
                                    color: count == nil || isDefaultBranch != false ? .warningInk : .label)]
        for (sha, subject) in commits {
            rows.append(.init(subject, detail: String(sha.prefix(8)), accessory: .disclosure) { open(sha, subject) })
        }
        let footer = !commits.isEmpty && commits.count < (count ?? 0)
            ? String(localized: "Showing the latest \(commits.count) commits.") : nil
        return .init(nil, rows, footer: footer)
    }
}

final class GitCommitReview: UIViewController {
    final class List: SettingsList {
        var approved = false

        override func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
            (cell.accessoryView as? UISwitch)?.isOn = approved
        }

        override func tableView(_ tableView: UITableView, heightForHeaderInSection section: Int) -> CGFloat {
            sections[section].title == nil ? .leastNormalMagnitude : UITableView.automaticDimension
        }

        override func tableView(_ tableView: UITableView, heightForFooterInSection section: Int) -> CGFloat {
            sections[section].footer == nil ? .leastNormalMagnitude : UITableView.automaticDimension
        }

        override func tableView(_ tableView: UITableView, viewForFooterInSection section: Int) -> UIView? {
            guard let text = sections[section].footer else { return nil }
            let footer = UITableViewHeaderFooterView(reuseIdentifier: nil)
            var content = UIListContentConfiguration.footer()
            content.text = text
            content.textProperties.numberOfLines = 0
            footer.contentConfiguration = content
            return footer
        }
    }

    static let olderHost = String(localized: "This host can push later commits or hook changes. Update the host to verify the destination and contents.")
    let list = List(style: .grouped)
    private var patch: UIViewController?
    let button = UIButton(configuration: .filled())
    private let noticeArea = UIScrollView()
    private var flashNotice = false
    private let warning = promptLabel("", style: .footnote, color: .warningInk)
    private var performAction: (() -> Void)?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        navigationItem.largeTitleDisplayMode = .never
        let content: UIViewController = patch ?? list
        addChild(content)
        view.addSubview(content.view)
        if patch == nil { list.tableView.sectionHeaderTopPadding = 0 }
        content.didMove(toParent: self)
        // The floating toolbar can cover the replacement switch when Duo unfolds.
        button.configuration?.buttonSize = .large
        button.configuration?.baseBackgroundColor = .appAccent
        button.configuration?.baseForegroundColor = .ink(light: 0xffffff, dark: 0x000000)
        button.configuration?.titleLineBreakMode = .byWordWrapping
        button.accessibilityIdentifier = "git.review.action"
        button.addAction(UIAction { [weak self] _ in self?.performAction?() }, for: .primaryActionTriggered)
        noticeArea.contentInsetAdjustmentBehavior = .never
        noticeArea.scrollsToTop = false
        noticeArea.addSubview(warning)
        view.addSubview(noticeArea)
        view.addSubview(button)
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        let safe = view.safeAreaLayoutGuide.layoutFrame
        guard safe.width > 32, safe.height > 0 else { return }

        // Lay out the approval first. An embedded reader's keyboard guide can
        // otherwise compress the notice to zero height.
        let width = safe.width - 32
        let size = CGSize(width: width, height: .greatestFiniteMagnitude)
        let height = max(44, ceil(button.sizeThatFits(size).height))
        button.frame = CGRect(x: safe.minX + 16, y: safe.maxY - 12 - height, width: width, height: height)
        var top = button.frame.minY
        if !noticeArea.isHidden {
            let full = ceil(warning.sizeThatFits(size).height)
            let visible = min(full, max(44, floor((top - safe.minY - 16) / 4)))
            top -= visible + 8
            noticeArea.frame = CGRect(x: button.frame.minX, y: top, width: width, height: visible)
            warning.frame = CGRect(x: 0, y: 0, width: width, height: full)
            noticeArea.contentSize = warning.bounds.size
            if flashNotice, full > visible, view.window != nil {
                flashNotice = false
                noticeArea.flashScrollIndicators()
            }
        }
        (patch ?? list).view.frame = CGRect(x: safe.minX, y: safe.minY, width: safe.width, height: max(0, top - 8 - safe.minY))
    }

    func showStaging(_ review: GitStagingReview, target: GitDiffBookmark, destination: String,
                     from diff: GitDiffViewController, perform: @escaping (GitStagingReview.Change) -> Void) {
        title = visibleApprovalText(target.branch)
        navigationItem.setCheckoutSubtitle(destination)
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        // A shortened row can still have its entire patch. Missing bytes must block staging.
        if let change = review.change, review.patches.count == 1, let file = review.patches.first,
           !file.isPartial, let text = file.textForLongLines {
            let reader = diff.textReader(text, lines: file.lines)
            patch = reader
            title = visibleApprovalText(file.path)
            navigationItem.setCheckoutSubtitle(destination + " · " + visibleApprovalText(target.branch))
            navigationItem.rightBarButtonItem = reader.searchButton
            let summary = change.version + "   +\(file.additions.formatted())  −\(file.deletions.formatted())"
            setAction(change.title, enabled: true, notice: summary, informational: true) { perform(change) }
            return
        }

        let preview = GitDiffViewController(title: target.path) { [review] in review.patches }
        patch = preview
        guard let change = review.change else {
            preview.comparesStaging = true
            let notice = review.patches.count > 1 ? String(localized: "The staged copy differs from disk. Both copies were kept.")
                : String(localized: "Only Git has these edits. They stayed staged.")
            setAction(String(localized: "Done"), enabled: true, notice: notice) { [weak self] in
                self?.dismiss(animated: true)
            }
            return
        }
        preview.revisionLabel = change.version
        let partial = review.patches.contains(where: \.isPartial)
        let notice = partial ? String(localized: "Partial diff. Review the full change in Terminal.")
            : String(localized: "The file on disk stays unchanged.")
        setAction(change.title, notice: notice, informational: !partial) { perform(change) }
        preview.onCoverageChange = { [weak self] coverage in self?.button.isEnabled = coverage == .opened }
    }

    func setAction(_ title: String, enabled: Bool = false, notice: String? = nil,
                   informational: Bool = false, perform: (() -> Void)? = nil) {
        warning.textColor = informational ? .appText.withAlphaComponent(0.72) : .warningInk
        warning.text = notice
        noticeArea.isHidden = notice == nil
        noticeArea.contentOffset = .zero
        viewIfLoaded?.setNeedsLayout()
        flashNotice = notice != nil
        button.configuration?.title = title
        button.isEnabled = enabled
        performAction = perform
    }
}

final class GitCommitViewController: UITableViewController, UITextViewDelegate {
    private let destination: String
    private(set) var branch: String?
    private let detachedAt: String?
    var commitTarget: JSON {
        if let branch { return .string(branch) }
        if let detachedAt { return ["detachedAt": .string(detachedAt)] }
        return .null
    }
    private var checkout: String {
        branch ?? String(localized: "Detached HEAD") + (detachedAt.map { " · " + $0.prefix(8) } ?? "")
    }
    private var files: [GitCommitFile]
    var preview: ((GitCommitFile, GitCommitFile.Patch) -> GitDiffViewController)?
    var onStale: ((GitCommitDraft) -> Void)?
    var reloadFiles: ((String?) async throws -> [GitCommitFile])?
    var loadPush: ((GitCommitDraft) async throws -> GitPushPreview)?
    var showCommit: ((String, String) -> UIViewController)?
    private var pushPreview: GitPushPreview?
    private var suggestedBranch: String?
    private var pushChanged = false
    private let action: GitCommitAction
    private let canCreateBranch: Bool
    private var isDefault: Bool
    private let submit: (GitCommitDraft, GitCommitViewController) -> Void
    private var included = IndexSet()
    private var updated: Set<Data> = []
    private weak var review: GitCommitReview?
    private var busy = false
    private var needsReview = false
    private let message = PlainReadingTextView(frame: .zero, textContainer: nil)
    private let createBranch = UISwitch()

    init(
        destination: String, branch: String?, files: [GitCommitFile], action: GitCommitAction, isDefault: Bool, canCreateBranch: Bool,
        draft: GitCommitDraft?, detachedAt: String? = nil, submit: @escaping (GitCommitDraft, GitCommitViewController) -> Void
    ) {
        self.destination = destination
        self.branch = branch
        self.detachedAt = detachedAt
        self.files = files
        self.action = action
        self.isDefault = isDefault
        self.canCreateBranch = canCreateBranch
        self.submit = submit
        super.init(style: .insetGrouped)
        restoreSelection(draft)
        message.text = draft?.message
        suggestedBranch = draft?.suggestedBranch
        let needsBranch = isDefault && action.operation == .request
        createBranch.isOn = canCreateBranch && (needsBranch || (draft?.newBranch ?? isDefault))
        createBranch.isEnabled = !needsBranch
    }

    private func restoreSelection(_ draft: GitCommitDraft?) {
        updated.removeAll()
        if let draft {
            // Git can distinguish names that compare equal as Swift strings.
            let selected = Dictionary(draft.files.map { (Data($0.path.utf8), $0) }, uniquingKeysWith: { first, _ in first })
            included = IndexSet(files.indices.filter { selected[Data(files[$0].path.utf8)] != nil })
            for index in included {
                let key = Data(files[index].path.utf8)
                guard let prior = selected[key] else { continue }
                if prior.version != files[index].version { updated.insert(key) }
                else if prior.version != nil { files[index].coverage = prior.coverage }
            }
        } else {
            included = IndexSet(integersIn: files.indices)
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = checkout
        navigationItem.setCheckoutSubtitle(destination)
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .cancel,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        createBranch.addAction(UIAction { [weak self] _ in self?.updateNextButton() }, for: .valueChanged)
        updateNextButton()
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
    }

    func textViewDidChange(_ textView: UITextView) {
        suggestedBranch = nil
        updateNextButton()
    }

    func textViewDidBeginEditing(_ textView: UITextView) {
        tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .none, animated: true)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? (canCreateBranch ? 2 : 1) : files.isEmpty ? 0 : files.count + 1
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        if section == 1, files.isEmpty { return String(localized: "No changes to show") }
        return section == 0 ? String(localized: "Commit message") : action.fileHeading
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        if section == 0 { return String(localized: "Leave the message blank to generate it with your configured model.") }
        return action.stagedOnly ? String(localized: "Unstaged edits stay on disk.") : nil
    }

    private var selectionSummary: String {
        var added = 0, removed = 0
        let count = "\(included.count.formatted()) / \(files.count.formatted())"
        for index in included {
            guard let insertions = files[index].insertions, let deletions = files[index].deletions else { return count }
            added += insertions
            removed += deletions
        }
        return added == 0 && removed == 0 ? count : "\(count)   +\(added.formatted())  −\(removed.formatted())"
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
            config.text = included.count == files.count ? String(localized: "Deselect all") : String(localized: "Select all")
            config.textProperties.color = view.tintColor
            config.secondaryText = selectionSummary
        } else {
            let file = files[indexPath.row - 1]
            let path = file.path
            config.text = visibleApprovalText(path)
            let notes = [
                updated.contains(Data(path.utf8)) ? String(localized: "Updated") : nil,
                file.coverage.values.contains(.partial) ? String(localized: "Partial diff") :
                    file.coverage.values.contains(.shortened) ? String(localized: "Long lines shortened") : nil,
                file.replacesStaged == true ? String(localized: "Separate staged changes") : nil,
            ].compactMap { $0 }
            if !notes.isEmpty {
                config.prefersSideBySideTextAndSecondaryText = false
                config.secondaryText = (notes + [file.counts].compactMap { $0 }).joined(separator: " · ")
                config.secondaryTextProperties.color = .warningInk
            } else { config.secondaryText = file.counts }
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
                updateNextButton()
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
            files: included.map { files[$0] }, allFilesListed: included.count == files.count,
            newBranch: createBranch.isOn, stagedOnly: action.stagedOnly,
            suggestedBranch: createBranch.isOn ? suggestedBranch : nil)
    }

    // Branch creation can finish before a concurrent edit stops the commit.
    func createdBranch(_ name: String) {
        branch = name
        title = name
        isDefault = false
        createBranch.isOn = false
        createBranch.isEnabled = true
    }

    private func updateNextButton() {
        let generate = loadPush != nil && createBranch.isOn && message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let label = generate ? String(localized: "Generate") : String(localized: "Next")
        if navigationItem.rightBarButtonItem?.title != label {
            navigationItem.rightBarButtonItem = UIBarButtonItem(
                primaryAction: UIAction(title: label) { [weak self] _ in self?.confirm() })
        }
        navigationItem.rightBarButtonItem?.isEnabled = !included.isEmpty
    }

    private func confirm() {
        message.resignFirstResponder()
        let draft = self.draft
        guard !busy, !draft.files.isEmpty, let nav = navigationController, nav.topViewController === self else { return }
        guard let loadPush else {
            presentReview(in: nav)
            return
        }
        busy = true
        tableView.isUserInteractionEnabled = false
        navigationItem.rightBarButtonItem = UIBarButtonItem(customView: UIActivityIndicatorView(style: .medium))
        (navigationItem.rightBarButtonItem?.customView as? UIActivityIndicatorView)?.startAnimating()
        Task { [weak self, weak nav] in
            let result: Result<GitPushPreview, Error>
            do { result = .success(try await loadPush(draft)) }
            catch { result = .failure(error) }
            guard let self, let nav, nav.topViewController === self, !nav.isBeingDismissed else { return }
            busy = false
            tableView.isUserInteractionEnabled = true
            updateNextButton()
            switch result {
            case .success(let preview):
                if let generated = preview.generatedMessage {
                    message.text = generated
                    suggestedBranch = preview.branch
                    updateNextButton()
                }
                pushPreview = preview
                presentReview(in: nav)
            case .failure(let error): reportFailure(error)
            }
        }
    }

    private func presentReview(in nav: UINavigationController) {
        if let pushPreview, !draft.newBranch, branch?.utf8.elementsEqual(pushPreview.branch.utf8) != true {
            reportFailure(RPCError(String(localized: "The checkout changed. Reopen Changes to check the branch.")))
            return
        }
        let page = GitCommitReview()
        review = page
        page.title = String(localized: "Review changes")
        page.navigationItem.backButtonDisplayMode = .minimal
        showReview(page, in: nav)
        nav.pushViewController(page, animated: true)
    }

    private func openPatch(_ file: GitCommitFile, _ kind: GitCommitFile.Patch) {
        guard !busy, let preview, let nav = navigationController, nav.topViewController === review else { return }
        let diff = preview(file, kind)
        diff.onVersionMismatch = { [weak self] in self?.selectionChanged() }
        diff.onCoverageChange = { [weak self, weak review, weak nav] coverage in
            guard let self, let review, self.review === review, let nav, !busy, !needsReview,
                  let index = included.first(where: {
                      self.files[$0].path.utf8.elementsEqual(file.path.utf8) && self.files[$0].version == file.version
                  }), files[index].coverage[kind] != coverage, files[index].coverage[kind] != .opened else { return }
            files[index].coverage[kind] = coverage
            // The picker is behind both the review and its patch. A row update forces layout offscreen.
            tableView.reloadData()
            showReview(review, in: nav)
        }
        nav.pushViewController(diff, animated: true)
    }

    private func showReview(_ page: GitCommitReview, in nav: UINavigationController) {
        let draft = self.draft
        page.list.approved = false
        page.navigationItem.leftBarButtonItem = UIBarButtonItem(title: String(localized: "Cancel"), primaryAction: UIAction {
            [weak nav] _ in nav?.popViewController(animated: true)
        })
        let name = visibleApprovalText(checkout)
        let context = destination + " · " + name
        page.navigationItem.setCheckoutSubtitle(context)
        let target =
            draft.newBranch
            ? pushPreview.map { String(localized: "Create \(visibleApprovalText($0.branch)) from \(name).") }
                ?? String(localized: "Create a branch from \(name).")
            : isDefault && pushPreview == nil ? String(localized: "This changes the default branch \(name).") : String(localized: "Use \(name).")
        let summary = draft.message.isEmpty ? String(localized: "Generate a message with your configured model.") : visibleApprovalText(draft.message)
        let details = SettingsList.Section(nil, [.init(summary, detail: destination + " · " + target)])
        if needsReview {
            page.navigationItem.leftBarButtonItem?.isEnabled = !busy
            let retry = busy ? String(localized: "Reading repository…") : String(localized: "Review updated files")
            page.setAction(retry, enabled: !busy) { [weak self] in self?.reloadSelection() }
            page.list.sections = [
                .init(nil, [
                    .init(pushChanged ? String(localized: "Push destination or history changed") : String(localized: "Selected files changed"),
                          detail: String(localized: "Nothing was committed. Your message and selection are saved."),
                          symbol: "exclamationmark.triangle", color: .warningInk),
                ]),
                details,
            ]
            page.list.tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .top, animated: false)
            return
        }
        func fileRow(_ file: GitCommitFile, _ kind: GitCommitFile.Patch) -> SettingsList.Row {
            let path = visibleApprovalText(file.path)
            let coverage = file.coverage[kind]
            let status = coverage.map { $0.warning ?? String(localized: "Opened") } ?? String(localized: "Not opened")
            let notes = [
                preview == nil ? nil : status,
                kind == .proposed && updated.contains(Data(file.path.utf8)) ? String(localized: "Updated") : nil,
                kind == .proposed ? file.counts : nil,
            ].compactMap { $0 }
            let detail = notes.isEmpty ? nil : notes.joined(separator: " · ")
            guard preview != nil else { return SettingsList.Row(path, detail: detail) }
            return SettingsList.Row(path, detail: detail, color: coverage?.warning == nil ? .label : .warningInk,
                                    accessory: .disclosure) { [weak self] in
                self?.openPatch(file, kind)
            }
        }
        let warning: String?
        if draft.files.first?.version == nil {
            warning = String(localized: "This host commits the latest file contents, even if they change after review.")
        } else if draft.files.contains(where: { $0.replacesStaged == nil }) {
            warning = String(localized: "This host may replace staged changes without warning. Check staging in Terminal or update the host.")
        } else if action.stagedOnly {
            warning = String(localized: "Unstaged edits stay on disk.")
        } else { warning = nil }
        let rows = draft.files.map { fileRow($0, .proposed) }
        var sections = [details]
        if let pushPreview {
            sections.append(pushPreview.section { [weak self, weak nav] sha, subject in
                guard let page = self?.showCommit?(sha, subject) else { return }
                nav?.pushViewController(page, animated: true)
            })
        } else if action.operation != .commit {
            sections.append(.init(nil, [.init(GitCommitReview.olderHost, symbol: "exclamationmark.triangle", color: .warningInk)]))
        }
        sections.append(.init(action.fileHeading + " · " + selectionSummary, rows, footer: warning))
        let separate = draft.files.filter { $0.replacesStaged == true }
        if !separate.isEmpty {
            var staged = separate.map { fileRow($0, .staged) }
            staged.append(.init(String(localized: "Replace staged changes"), accessory: .toggle(false) {
                [weak self, weak page] value in
                guard let self, let page, review === page, !busy, !needsReview else { return }
                page.list.approved = value
                page.button.isEnabled = value
            }))
            sections.append(.init(String(localized: "Staged changes"), staged,
                footer: String(localized: "This replaces the staged edits. To commit those edits instead, choose Commit staged changes.")))
        }
        let notice: String?
        let unopened = draft.files.count { $0.coverage[.proposed] == nil } + separate.count { $0.coverage[.staged] == nil }
        var informational = false
        if separate.contains(where: { $0.coverage[.staged] == .partial }) {
            notice = String(localized: "Partial diff. This replaces unseen staged changes.")
        } else if draft.files.contains(where: { $0.coverage[.proposed] == .partial }) {
            notice = String(localized: "Partial diff. This commits all selected changes.")
        } else if draft.files.contains(where: { $0.coverage.values.contains(.shortened) }) {
            notice = String(localized: "Long lines shortened") + " · " + String(localized: "View as text")
        } else if preview != nil, unopened > 0 {
            notice = String(localized: "Unopened diffs") + " · " + unopened.formatted()
            informational = true
        } else { notice = nil }
        page.setAction(action.title, enabled: separate.isEmpty, notice: notice, informational: informational) { [weak self, weak nav, weak page] in
            guard let self, !busy, !needsReview, let nav, let page, review === page,
                  nav.topViewController === page, !nav.isBeingDismissed, separate.isEmpty || page.list.approved else { return }
            var confirmed = draft
            confirmed.replaceStaged = page.list.approved
            confirmed.pushVersion = pushPreview?.version
            setBusy(true, on: page)
            page.navigationItem.leftBarButtonItem = UIBarButtonItem(title: String(localized: "Hide"), primaryAction: UIAction {
                [weak nav] _ in nav?.dismiss(animated: true)
            })
            showProgress(String(localized: "Working…"))
            submit(confirmed, self)
        }
        page.list.sections = sections
    }

    func showProgress(_ label: String) {
        guard busy, let review else { return }
        review.setAction(label)
    }

    private func setBusy(_ value: Bool, on page: GitCommitReview) {
        busy = value
        navigationController?.interactivePopGestureRecognizer?.isEnabled = !value
        navigationItem.rightBarButtonItem?.isEnabled = !value && !included.isEmpty
        page.navigationItem.leftBarButtonItem?.isEnabled = !value
        page.list.tableView.isUserInteractionEnabled = !value
    }

    func selectionChanged(pushChanged: Bool = false) {
        self.pushChanged = pushChanged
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
            let response: Result<([GitCommitFile], GitPushPreview?), Error>
            do {
                let files = try await reloadFiles(branch)
                let push = try await self?.loadPush?(previous)
                response = .success((files, push))
            }
            catch { response = .failure(error) }
            guard let self, let nav, let review else { return }
            setBusy(false, on: review)
            guard nav.topViewController === review else { return }
            switch response {
            case .success(let (files, push)):
                pushPreview = push
                self.files = files
                restoreSelection(previous)
                needsReview = false
                tableView.reloadData()
                navigationItem.rightBarButtonItem?.isEnabled = !included.isEmpty
                guard included.count == previous.files.count else {
                    nav.popToViewController(self, animated: true)
                    return
                }
                showReview(review, in: nav)
                if updated.count == 1, let change = draft.files.first(where: { self.updated.contains(Data($0.path.utf8)) }) {
                    openPatch(change, .proposed)
                }
            case .failure(let error):
                showReview(review, in: nav)
                review.reportFailure(error)
            }
        }
    }
}
