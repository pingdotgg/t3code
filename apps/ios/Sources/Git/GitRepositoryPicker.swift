import UIKit

final class GitRepositoryPicker: UITableViewController {
    private let rpc: RPCClient
    private let socket: Int
    private let projectID: String
    private let cwd: String
    private let branch: String
    private let add: (GitRepository) async throws -> Void
    private var request: Task<Void, Never>?
    private var repositories: [GitRepository] = []

    init(rpc: RPCClient, socket: Int, projectID: String, cwd: String, branch: String,
         add: @escaping (GitRepository) async throws -> Void) {
        self.rpc = rpc
        self.socket = socket
        self.projectID = projectID
        self.cwd = cwd
        self.branch = branch
        self.add = add
        super.init(style: .plain)
        title = String(localized: "Add repository")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { request?.cancel() }

    static func checkoutWarning(required branch: String, current: String?) -> String {
        let required = String(localized: "Requires branch \(visibleApprovalText(branch))")
        let restore = String(localized: "Restore the original checkout, then try again.")
        return [required, current, restore].compactMap { $0 }.joined(separator: "\n")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "repository")
        load()
    }

    private func load() {
        repositories = []
        tableView.reloadData()
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        request = Task { [weak self, rpc, projectID, socket, cwd] in
            do {
                // A repository can be cloned or added from another machine while Changes is open.
                async let listed = rpc.call("workspace.listFolders", ["projectId": .string(projectID)], on: socket)
                let response = try await rpc.call("workspace.taskFolder", ["worktreePath": .string(cwd)], on: socket)
                let folder = response["taskFolder"]
                guard response["supportsBranchGuardedAdd"] == true, folder["projectId"].string == projectID,
                      folder["projectPath"].string?.utf8.elementsEqual(cwd.utf8) == true else { throw RPCSubscription.changed }
                let choices = GitRepository.addable(try await listed["folders"].array ?? [], to: folder)
                guard let self, !Task.isCancelled else { return }
                repositories = choices
                var empty = UIContentUnavailableConfiguration.empty()
                empty.text = String(localized: "No other repositories")
                contentUnavailableConfiguration = choices.isEmpty ? empty : nil
                tableView.reloadData()
            } catch {
                guard let self, !Task.isCancelled else { return }
                var empty = UIContentUnavailableConfiguration.empty()
                empty.text = (error as? RPCError)?.detail["detail"].string ?? error.localizedDescription
                empty.button.title = String(localized: "Try again")
                empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load() }
                contentUnavailableConfiguration = empty
            }
        }
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        repositories.isEmpty ? nil : String(localized: "Requires branch \(visibleApprovalText(branch))")
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { repositories.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "repository", for: indexPath)
        let repository = repositories[indexPath.row]
        var config = UIListContentConfiguration.subtitleCell()
        config.text = repository.name
        config.secondaryText = repository.path
        config.secondaryTextProperties.color = .secondaryLabel
        config.secondaryTextProperties.lineBreakMode = .byTruncatingMiddle
        config.secondaryTextProperties.numberOfLines = 1
        config.image = UIImage(systemName: "plus")
        cell.contentConfiguration = config
        cell.backgroundColor = .appBackground
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let repository = repositories[indexPath.row]
        repositories = []
        tableView.reloadData()
        var loading = UIContentUnavailableConfiguration.loading()
        loading.text = String(localized: "Adding \(repository.name)…")
        contentUnavailableConfiguration = loading
        // Finish an accepted add even if the user goes Back while Git is working.
        Task { [weak self, add] in
            do {
                try await add(repository)
                guard let self else { return }
                if navigationController?.topViewController === self { navigationController?.popViewController(animated: true) }
                else { load() }
            } catch {
                guard let self, !Task.isCancelled else { return }
                showAddFailure(error)
            }
        }
    }

    private func showAddFailure(_ error: Error) {
        let failure = (error as? RPCError)?.detail
        var message = UIContentUnavailableConfiguration.empty()
        message.text = String(localized: "Couldn’t add repository")
        if let checkout = failure?.object?["checkoutBranch"] {
            let current = checkout.string.map { String(localized: "Current branch \(visibleApprovalText($0))") }
            message.secondaryText = Self.checkoutWarning(required: branch, current: current)
        } else {
            message.secondaryText = failure?["detail"].string ?? error.localizedDescription
        }
        message.button.title = String(localized: "Open Changes")
        message.buttonProperties.primaryAction = UIAction { [weak self] _ in
            guard let self, let navigationController, navigationController.topViewController === self else { return }
            navigationController.popViewController(animated: true)
        }
        message.secondaryButton.title = String(localized: "Try again")
        message.secondaryButtonProperties.primaryAction = UIAction { [weak self] _ in self?.load() }
        contentUnavailableConfiguration = message
    }
}
