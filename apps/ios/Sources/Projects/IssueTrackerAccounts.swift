import UIKit

@MainActor
struct IssueTrackerAccess {
    private weak var owner: WorkspaceController?
    private let environment: SavedEnvironment
    let project: Project?
    let subscription: RPCSubscription
    let multiple: Bool
    let machine: String

    init?(_ owner: WorkspaceController, project: Project?) {
        guard let configuration = owner.configuration else { return nil }
        self.owner = owner
        self.project = project
        environment = owner.environment
        subscription = configuration.subscription
        multiple = configuration.catalog.supportsIssueTrackerAccounts
        machine = visibleApprovalText(MachineInbox.name(owner.environment, among: owner.sessions?.machines.map(\.environment) ?? []))
        guard current != nil else { return nil }
    }

    var current: WorkspaceController? {
        guard let owner, owner.environment == environment, owner.catalogReady, owner.shellReady,
              owner.configuration?.subscription == subscription, owner.catalog?.supportsIssueTrackers == true,
              owner.catalog?.supportsIssueTrackerAccounts == multiple, environment.permissions.contains("orchestration:read"),
              owner.sessions == nil || owner.sessions?.active === owner else { return nil }
        if let project {
            guard owner.canOperate, let live = owner.project(project.id), live.title == project.title,
                  live.workspaceRoot.utf8.elementsEqual(project.workspaceRoot.utf8), live.raw["archivedAt"] == .null,
                  !live.isScratch(root: owner.catalog?.scratchWorkspaceRoot) else { return nil }
        }
        return owner
    }

    var writable: Bool { current?.environment.permissions.contains("settings:write") == true }

    // A read can follow a reconnect. An open form must keep the subscription it started on.
    func refreshed() -> Self? {
        guard let owner, owner.environment == environment else { return nil }
        return Self(owner, project: project)
    }

    func read(_ owner: WorkspaceController) async throws -> ProjectTrackers {
        guard current === owner else { throw RPCSubscription.changed }
        let list = try await owner.rpc.call("issueTrackers.list", [:], whileActive: subscription)
        guard current === owner else { throw RPCSubscription.changed }
        return try ProjectTrackers(list, projectID: project?.id, multiple: multiple)
    }
}

extension ProjectTrackers {
    struct Account: Equatable {
        struct Field: Equatable {
            let key: String
            let label: String
            let placeholder: String?
            let value: String?
        }

        let key: Key
        let name: String
        let host: String
        let connected: Bool
        let user: String?
        let workspace: String?
        let scopes: [String: String]
        let credential: String
        let help: URL?
        let fields: [Field]

        var title: String { visibleApprovalText([name, workspace, user].compactMap { $0 }.joined(separator: " · ")) }
        var usable: Bool { connected && user != nil }

        init(_ row: JSON, added: Bool) throws {
            key = try Key(row, added: added)
            let descriptor = row["credential"]
            guard let name = row["displayName"].string, !name.isEmpty, let host = row["host"].string, !host.isEmpty,
                  let connected = row["connected"].bool, let scopes = row["scopes"].array,
                  let label = descriptor["label"].string, !label.isEmpty,
                  descriptor["fields"] == .null || descriptor["fields"].array != nil,
                  row["account"] == .null || (connected && row["account"].string?.isEmpty == false)
            else { throw ProjectThreadDefaults.changed }
            self.name = name
            self.host = host
            self.connected = connected
            user = row["account"].string
            workspace = row["workspace"].string
            credential = visibleApprovalText(label)
            help = ProviderSignIn.webURL(descriptor["helpUrl"]).flatMap { $0.scheme?.lowercased() == "https" ? $0 : nil }
            var keys = Set<String>()
            fields = try (descriptor["fields"].array ?? []).map { field in
                guard let id = field["key"].string, !id.isEmpty, keys.insert(id).inserted,
                      let title = field["label"].string, !title.isEmpty else { throw ProjectThreadDefaults.changed }
                return Field(key: id, label: visibleApprovalText(title), placeholder: field["placeholder"].string.map(visibleApprovalText),
                             value: row["fields"][id].string)
            }
            var offered: [String: String] = [:]
            for item in scopes {
                guard let id = item["key"].string, !id.isEmpty, let title = item["name"].string, offered[id] == nil else {
                    throw ProjectThreadDefaults.changed
                }
                offered[id] = title
            }
            self.scopes = offered
        }
    }

    func canAdd(_ account: Account) -> Bool {
        multiple && account.key.accountID == nil && (account.connected || entries.contains {
            $0.key.tracker == account.key.tracker && $0.key.accountID != nil
        })
    }

    func linked(_ key: Key) -> [String: Link] { bindings.filter { $0.value.account == key } }

    // Only the token is secret. The host describes the other fields and returns their saved values.
    func credentialRequest(_ account: Account, adding: Bool, token: String?, fields: [String], checking live: Self) throws -> JSON {
        guard let revision, live.revision == revision, entries.contains(account), live.entries.contains(account),
              linked(account.key) == live.linked(account.key), !adding || (canAdd(account) && live.canAdd(account))
        else { throw ProjectThreadDefaults.changed }
        var request: JSON = ["tracker": .string(account.key.tracker), "expectedRevision": .string(revision), "token": .null]
        if adding { request["addAccount"] = true }
        else if let id = account.key.accountID { request["accountId"] = .string(id) }
        guard let token else {
            guard !adding, account.connected else { throw ProjectThreadDefaults.changed }
            return request
        }
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf16.count <= 4096, fields.count == account.fields.count else {
            throw ProjectThreadDefaults.changed
        }
        request["token"] = .string(trimmed)
        for (field, value) in zip(account.fields, fields) {
            let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty, text.utf16.count <= 512 else { throw ProjectThreadDefaults.changed }
            request["fields"][field.key] = .string(text)
        }
        return request
    }

    func verify(_ reply: JSON, account: Account, adding: Bool, disconnect: Bool, fields: [String], result: Self) throws {
        let received = try Account(reply, added: adding || account.key.accountID != nil)
        let key = received.key
        guard result.revision != nil, result.revision != revision, received.host == account.host, key.tracker == account.key.tracker,
              adding ? !entries.contains(where: { $0.key == key }) : key == account.key else { throw ProjectThreadDefaults.changed }
        let fresh = result.entries.first { $0.key == key }
        if disconnect {
            guard !received.connected, result.linked(key).isEmpty,
                  key.accountID == nil ? fresh == received : fresh == nil else { throw ProjectThreadDefaults.changed }
        } else {
            guard received.usable, fresh == received, result.linked(key) == linked(key),
                  received.fields.map(\.value) == fields.map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) }) else {
                throw ProjectThreadDefaults.changed
            }
        }
    }
}

final class IssueTrackerAccountsPage: SettingsList {
    private var access: IssueTrackerAccess
    private var directory: ProjectTrackers?
    private var loading = false
    private var reloadProjects = false

    init?(owner: WorkspaceController, project: Project? = nil) {
        guard let access = IssueTrackerAccess(owner, project: project) else { return nil }
        self.access = access
        super.init(style: .insetGrouped)
        title = project == nil ? String(localized: "Issue trackers") : String(localized: "Manage accounts")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.load() }, for: .valueChanged)
        load()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if reloadProjects { reloadProjects = false; load() }
    }

    private func load() {
        guard !loading else { return }
        if let refreshed = access.refreshed() { access = refreshed }
        loading = true
        directory = nil
        render()
        Task {
            defer {
                loading = false
                refreshControl?.endRefreshing()
                render()
            }
            guard let owner = access.current else { return }
            directory = try? await access.read(owner)
        }
    }

    private func render(unconfirmed: Bool = false) {
        let header = Row(access.machine, detail: access.project.map { visibleApprovalText($0.title) }, symbol: "server.rack")
        guard let directory, let owner = access.current else {
            let retry = Row(String(localized: "Try again"), symbol: "arrow.clockwise", color: .tintColor) { [weak self] in self?.load() }
            let warning = unconfirmed ? String(localized: "Could not confirm the change. Refresh and check access.") : nil
            sections = [Section(nil, [header], footer: warning), Section(nil, [loading ? Row(String(localized: "Loading…")) : retry])]
            return
        }
        let edit = access.writable && directory.revision != nil
        let note = !access.writable ? String(localized: "Read only") :
            directory.revision == nil ? String(localized: "Update T3 Code on this machine.") : nil
        var result = [Section(nil, [header], footer: note)]
        for first in directory.entries where first.key.accountID == nil {
            var rows = directory.entries.filter { $0.key.tracker == first.key.tracker }.map { item in
                let state = item.usable ? String(localized: "Connected") :
                    item.connected ? String(localized: "Could not verify the saved credential.") : String(localized: "Disconnected")
                let linked = directory.linked(item.key).keys.sorted()
                let names = linked.prefix(2).map { owner.project($0)?.title ?? $0 }
                let more = linked.count > 2 ? " +\(linked.count - 2)" : ""
                let detail = visibleApprovalText(([state] + names).joined(separator: " · ") + more)
                return Row(directory.label(item), detail: detail, symbol: item.usable ? "checkmark.circle" : "person.crop.circle",
                           accessory: edit ? .disclosure : .none, action: edit ? { [weak self] in self?.edit(item) } : nil)
            }
            if edit, directory.canAdd(first) {
                rows.append(Row(String(localized: "Add account"), symbol: "plus", color: .tintColor, accessory: .disclosure) { [weak self] in
                    self?.edit(first, adding: true)
                })
            }
            result.append(Section(nil, rows))
        }
        if directory.entries.isEmpty { result.append(Section(nil, [Row(String(localized: "No results"))])) }
        if access.project == nil, owner.canOperate, !directory.accounts.isEmpty {
            result.append(Section(nil, [Row(String(localized: "Choose a project"), symbol: "folder", accessory: .disclosure) { [weak self] in
                self?.chooseProject()
            }], footer: String(localized: "Choose one account. New issues go to the first team or project you select.")))
        }
        sections = result
    }

    private func chooseProject() {
        guard let owner = access.current else { return }
        let projects = owner.projects.filter { $0.raw["archivedAt"] == .null && !$0.isScratch(root: owner.catalog?.scratchWorkspaceRoot) }
        guard !projects.isEmpty else { return failure(String(localized: "No projects yet")) }
        let picker = SidebarProjects(projects: projects, mode: .review, selectedID: nil)
        picker.onPick = { [weak self] project in
            guard let self, let project, let current = access.current,
                  let page = ProjectTrackersPage(owner: current, project: project, machine: access.machine, manageAccounts: false) else { return }
            reloadProjects = true
            navigationController?.pushViewController(page, animated: true)
        }
        let nav = UINavigationController(rootViewController: picker)
        owner.placeSheet(nav)
        present(nav, animated: true)
    }

    private func edit(_ account: ProjectTrackers.Account, adding: Bool = false) {
        guard access.writable, let directory, directory.revision != nil, directory.entries.contains(account),
              !adding || directory.canAdd(account) else { return }
        let form = IssueTrackerEditor(access: access, directory: directory, account: account, adding: adding) { [weak self] confirmed in
            self?.directory = confirmed
            self?.render(unconfirmed: confirmed == nil)
        }
        navigationController?.pushViewController(form, animated: true)
    }
}

private final class IssueTrackerEditor: SettingsList, UITextFieldDelegate {
    private let access: IssueTrackerAccess
    private let directory: ProjectTrackers
    private let account: ProjectTrackers.Account
    private let adding: Bool
    private let finish: (ProjectTrackers?) -> Void
    private let token = ProjectField()
    private var fields: [ProjectField] = []
    private var cells: [ProjectFormCell] = []
    private var busy = false

    init(access: IssueTrackerAccess, directory: ProjectTrackers, account: ProjectTrackers.Account, adding: Bool,
         finish: @escaping (ProjectTrackers?) -> Void) {
        self.access = access
        self.directory = directory
        self.account = account
        self.adding = adding
        self.finish = finish
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }

    private var replacing: Bool { !adding && account.connected }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = adding ? String(localized: "Add account") : visibleApprovalText(account.name)
        let action = replacing ? String(localized: "Replace") : String(localized: "Connect")
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: action, style: .done, target: self, action: #selector(save))
        tableView.keyboardDismissMode = .interactive
        let label = adding ? visibleApprovalText(account.name) : directory.label(account)
        var result = [Section(nil, [Row(label, detail: access.machine, symbol: "server.rack")])]
        for item in account.fields {
            let field = ProjectField()
            field.placeholder = item.placeholder ?? item.label
            field.accessibilityLabel = item.label
            field.text = adding ? nil : item.value
            field.returnKeyType = .next
            fields.append(field)
            result.append(Section(item.label, [Row(item.label)]))
        }
        token.isSecureTextEntry = true
        token.textContentType = .oneTimeCode
        token.accessibilityLabel = account.credential
        token.placeholder = account.credential
        result.append(Section(account.credential, [Row(account.credential)]))
        for input in fields + [token] {
            input.writingToolsBehavior = .none
            input.delegate = self
            input.addAction(UIAction { [weak self] _ in self?.update() }, for: .editingChanged)
            cells.append(ProjectFormCell(input))
        }
        var actions: [Row] = []
        if let url = account.help {
            actions.append(Row(String(localized: "Create a credential"), detail: url.host, symbol: "arrow.up.right", color: .tintColor) {
                UIApplication.shared.open(url)
            })
        }
        if replacing {
            actions.append(Row(String(localized: "Disconnect"), symbol: "minus.circle", color: .systemRed) { [weak self] in
                self?.confirm(disconnect: true)
            })
        }
        if !actions.isEmpty { result.append(Section(nil, actions)) }
        sections = result
        NotificationCenter.default.addObserver(self, selector: #selector(clearSecret), name: UIApplication.didEnterBackgroundNotification, object: nil)
        update()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        clearSecret()
    }

    @objc private func clearSecret() {
        token.text = nil
        token.undoManager?.removeAllActions(withTarget: token)
        update()
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        guard cells.indices.contains(path.section - 1) else { return super.tableView(tableView, cellForRowAt: path) }
        let cell = cells[path.section - 1]
        cell.backgroundColor = .secondarySystemGroupedBackground
        return cell
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if let index = fields.firstIndex(where: { $0 === textField }) { (fields + [token])[index + 1].becomeFirstResponder() }
        else { textField.resignFirstResponder() }
        return false
    }

    private func update() {
        let complete = (fields + [token]).allSatisfy { input in
            let text = (input.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return !text.isEmpty && text.utf16.count <= (input === token ? 4096 : 512)
        }
        navigationItem.rightBarButtonItem?.isEnabled = !busy && access.writable && complete
    }

    @objc private func save() {
        guard navigationItem.rightBarButtonItem?.isEnabled == true else { return }
        if replacing || (!adding && !directory.linked(account.key).isEmpty) { confirm(disconnect: false) }
        else { submit(disconnect: false, projects: []) }
    }

    private func affected() -> [String] {
        guard !adding else { return [] }
        return directory.linked(account.key).keys.sorted().map { id in
            guard let project = access.current?.project(id) else { return id }
            return project.title + " · " + project.workspaceRoot
        }
    }

    private func confirm(disconnect: Bool) {
        guard !busy else { return }
        guard access.writable else { clearSecret(); return failure(String(localized: "This account cannot be changed.")) }
        if disconnect { clearSecret() }
        let title = disconnect ? String(localized: "Disconnect this account?") : String(localized: "Replace the saved credential?")
        let warning = disconnect ? String(localized: "Disconnecting removes these project links.") :
            String(localized: "Linked projects will use the new credential.")
        let projects = affected()
        let details = [access.machine, directory.label(account)] + (projects.isEmpty ? [] : [warning] + projects)
        let alert = UIAlertController(title: title, message: visibleApprovalText(details.joined(separator: "\n")), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in self?.clearSecret() })
        let action = disconnect ? String(localized: "Disconnect") : String(localized: "Replace")
        alert.addAction(UIAlertAction(title: action, style: .destructive) { [weak self] _ in
            self?.submit(disconnect: disconnect, projects: projects)
        })
        present(alert, animated: true)
    }

    private func submit(disconnect: Bool, projects: [String]) {
        guard !busy else { return }
        guard let owner = access.current, access.writable else { clearSecret(); return failure(String(localized: "This account cannot be changed.")) }
        busy = true
        view.endEditing(true)
        tableView.isUserInteractionEnabled = false
        navigationController?.isModalInPresentation = true
        navigationItem.hidesBackButton = true
        navigationItem.rightBarButtonItem?.title = String(localized: "Saving…")
        update()
        Task {
            let confirmed: ProjectTrackers?
            var rejected = false
            do {
                let live = try await access.read(owner)
                guard navigationController?.topViewController === self, access.writable, projects == affected(),
                      UIApplication.shared.applicationState == .active else { throw RPCSubscription.changed }
                let values = fields.map { $0.text ?? "" }
                let reply = try await send(owner, disconnect: disconnect, values: values, live: live)
                let result = try await access.read(owner)
                try directory.verify(reply, account: account, adding: adding, disconnect: disconnect, fields: values, result: result)
                confirmed = result
            } catch {
                rejected = (error as? RPCError)?.detail["reason"] == "rejected"
                confirmed = nil
            }
            navigationController?.isModalInPresentation = false
            navigationItem.hidesBackButton = false
            tableView.isUserInteractionEnabled = true
            busy = false
            clearSecret()
            if rejected, access.writable, navigationController?.topViewController === self {
                navigationItem.rightBarButtonItem?.title = replacing ? String(localized: "Replace") : String(localized: "Connect")
                return failure(String(localized: "Check the sign-in fields and try again."))
            }
            finish(confirmed)
            if navigationController?.topViewController === self { navigationController?.popViewController(animated: true) }
        }
    }

    private func send(_ owner: WorkspaceController, disconnect: Bool, values: [String], live: ProjectTrackers) async throws -> JSON {
        let body = try directory.credentialRequest(account, adding: adding, token: disconnect ? nil : token.text ?? "",
                                                   fields: values, checking: live)
        clearSecret()
        return try await owner.rpc.call("issueTrackers.connect", body, whileActive: access.subscription)
    }
}
