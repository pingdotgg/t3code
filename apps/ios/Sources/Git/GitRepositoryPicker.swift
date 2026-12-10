import UIKit

final class GitRepositoryPicker: UITableViewController {
    private let rpc: RPCClient
    private let subscription: RPCSubscription
    private let projectID: String
    private let cwd: String
    private let add: (GitRepository) async throws -> Void
    private var request: Task<Void, Never>?
    private var repositories: [GitRepository] = []

    init(rpc: RPCClient, subscription: RPCSubscription, projectID: String, cwd: String,
         add: @escaping (GitRepository) async throws -> Void) {
        self.rpc = rpc
        self.subscription = subscription
        self.projectID = projectID
        self.cwd = cwd
        self.add = add
        super.init(style: .plain)
        title = String(localized: "Add repository")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { request?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "repository")
        load()
    }

    private func load() {
        repositories = []
        tableView.reloadData()
        contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        request = Task { [weak self, rpc, projectID, subscription, cwd] in
            do {
                // A repository can be cloned or added from another machine while Changes is open.
                async let listed = rpc.call("workspace.listFolders", ["projectId": .string(projectID)], whileActive: subscription)
                let response = try await rpc.call("workspace.taskFolder", ["worktreePath": .string(cwd)], whileActive: subscription)
                let folder = response["taskFolder"]
                guard response["supportsGuardedAdd"] == true, folder["projectId"].string == projectID,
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
        repositories.isEmpty ? nil : String(localized: "Add a worktree on this thread’s branch")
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
        cell.backgroundColor = .black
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
                load()
                if view.window != nil {
                    let detail = (error as? RPCError)?.detail["detail"].string
                    reportFailure(RPCError(detail ?? error.localizedDescription))
                }
            }
        }
    }
}
