import UIKit
import UniformTypeIdentifiers

final class ScheduledTasksViewController: SettingsList {
    var onOpenThread: ((ThreadSummary) -> Void)?
    let rpc: RPCClient
    let environment: SavedEnvironment
    let projects: [Project]
    let catalog: ProviderCatalog?
    let workspace: WorkspaceData?
    var canOperate: Bool { environment.permissions.contains("orchestration:operate") }
    private(set) var zone: String?
    private var groups: [[JSON]] = []
    fileprivate private(set) var webhooks: [String: WebhookAddress] = [:]
    // The settings list can close between Copy and Rotate. Keep only revisions in the machine session.
    final class WebhookCopies {
        fileprivate var needsCopy = Set<String>()
        fileprivate var copied: (id: String, revision: String, changeCount: Int)?
    }
    fileprivate let copies: WebhookCopies
    private var pending = Set<JSON>()
    private(set) var unavailable = false
    private var stream: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var editor: ScheduledTaskViewController? {
        navigationController?.viewControllers.compactMap { $0 as? ScheduledTaskViewController }.last
    }

    init(rpc: RPCClient, environment: SavedEnvironment, projects: [Project], catalog: ProviderCatalog?,
         workspace: WorkspaceData?, copies: WebhookCopies) {
        self.copies = copies
        self.rpc = rpc
        self.environment = environment
        self.projects = projects
        self.catalog = catalog
        self.workspace = workspace
        super.init(style: .insetGrouped)
        title = String(localized: "Scheduled tasks")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { stream?.cancel(); connection?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        if canOperate {
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .add, primaryAction: UIAction { [weak self] _ in
                self?.open(nil)
            })
            navigationItem.rightBarButtonItem?.accessibilityLabel = String(localized: "New scheduled task")
            connection = Task { [weak self, rpc] in
                for await status in await rpc.statusUpdates(connect: false) where status != .connected {
                    guard let self, !Task.isCancelled else { return }
                    guard !webhooks.isEmpty else { continue }
                    webhooks = [:]
                    editor?.receivedUpdate()
                }
            }
        }
        subscribe()
    }

    private func subscribe() {
        stream?.cancel()
        webhooks = [:]
        unavailable = true
        sections = [Section(nil, [Row(String(localized: "Loading tasks…"), color: .secondaryLabel)])]
        stream = Task { [weak self, rpc] in
            do {
                let updates = try await rpc.stream("scheduledTasks.subscribe", [:]) { ($0, $1) }
                for try await (snapshot, subscription) in updates {
                    guard let active = await rpc.connection, active.socketID == subscription.socketID else { continue }
                    guard let self, !Task.isCancelled else { return }
                    unavailable = false
                    var addresses: [String: WebhookAddress] = [:]
                    let tasks: [JSON] = (snapshot["tasks"].array ?? []).compactMap { raw in
                        guard var fields = raw.object else { return nil }
                        if let hook = WebhookAddress(task: raw, environment: active.environment, subscription: subscription) {
                            addresses[hook.taskID] = hook
                        }
                        fields["webhook"] = nil
                        return .object(fields)
                    }
                    updateWebhooks(addresses)
                    zone = snapshot["timeZone"].string
                    let grouped = Dictionary(grouping: tasks) { $0["projectId"].string ?? "" }
                    let names = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0.title) })
                    let ordered = grouped.keys.sorted { (names[$0] ?? $0).localizedStandardCompare(names[$1] ?? $1) == .orderedAscending }
                    groups = ordered.map { grouped[$0, default: []] }
                    sections = ordered.isEmpty ? [Section(nil, [Row(String(localized: "No scheduled tasks yet."), color: .secondaryLabel)])] :
                        zip(ordered, groups).map { id, tasks in Section(names[id] ?? id, tasks.map(self.row)) }
                    editor?.receivedUpdate()
                }
                throw URLError(.networkConnectionLost)
            } catch {
                guard let self, !Task.isCancelled else { return }
                unavailable = true
                webhooks = [:]
                editor?.receivedUpdate()
                sections = [Section(nil, [Row(String(localized: "Try again"), detail: error.localizedDescription, color: .systemOrange) { [weak self] in
                    self?.subscribe()
                }])]
            }
        }
    }

    private func row(_ task: JSON) -> Row {
        let enabled = task["enabled"].bool == true
        let next = enabled ? Self.date(task["nextRunAt"]).map { String(localized: "Next run \($0)") } : String(localized: "Paused")
        let running = task["lastRunStatus"] == "running" ? String(localized: "Running") : nil
        let schedule = ScheduleDraft.description(task["schedule"], zone: zone)
        let error = task["lastRunError"].string.map { String($0.prefix(160)) }
        let detail = [schedule, running, next, task["blockedByPolicy"].string, error].compactMap { $0 }
        return Row(task["title"].string ?? "", detail: detail.joined(separator: "\n"),
                   symbol: enabled ? "clock" : "pause.circle", color: enabled ? .label : .secondaryLabel, accessory: .disclosure) { [weak self] in
            guard let self, !pending.contains(task["id"]) else { return }
            open(task)
        }
    }

    fileprivate func task(_ id: JSON) -> JSON? {
        groups.joined().first { $0["id"] == id }
    }

    private func updateWebhooks(_ addresses: [String: WebhookAddress]) {
        copies.needsCopy.formIntersection(addresses.values.compactMap(\.revision))
        for (id, hook) in addresses {
            if let previous = webhooks[id], previous.createdAt == hook.createdAt,
               let revision = hook.revision, previous.url.lastPathComponent != hook.url.lastPathComponent {
                copies.needsCopy.insert(revision)
            }
        }
        if let copied = copies.copied, addresses[copied.id]?.revision != copied.revision {
            // A reconnect can skip the snapshot that retired our copy. Never read clipboard contents.
            if let revision = addresses[copied.id]?.revision { copies.needsCopy.insert(revision) }
            if UIPasteboard.general.changeCount == copied.changeCount { UIPasteboard.general.items = [] }
            copies.copied = nil
        }
        webhooks = addresses
    }

    fileprivate func copyAddress(_ hook: WebhookAddress) -> Int? {
        let board = UIPasteboard.general
        let before = board.changeCount
        board.setItems([[UTType.plainText.identifier: hook.url.absoluteString]],
                       options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(300)])
        let count = board.changeCount
        guard count != before else { return nil }
        if let revision = hook.revision {
            copies.needsCopy.remove(revision)
            copies.copied = (hook.taskID, revision, count)
        }
        return count
    }

    fileprivate func rotate(_ hook: WebhookAddress) async throws {
        guard webhooks[hook.taskID] == hook, let revision = hook.revision else { throw RPCSubscription.changed }
        do {
            let input: JSON = ["id": .string(hook.taskID), "expectedRevision": .string(revision)]
            let result = try await rpc.call("scheduledTasks.rotateWebhookToken", input, whileActive: hook.subscription)
            guard let active = await rpc.connection, active.socketID == hook.subscription.socketID else { throw RPCSubscription.changed }
            guard let next = WebhookAddress(task: result["task"], environment: active.environment, subscription: hook.subscription),
                  next.taskID == hook.taskID, next.createdAt == hook.createdAt,
                  let nextRevision = next.revision, nextRevision != revision,
                  next.url.lastPathComponent != hook.url.lastPathComponent else { throw EnvironmentAuthError.invalidResponse }
            // A newer subscription snapshot wins even if this reply arrives last.
            if webhooks[hook.taskID] == hook {
                var updated = webhooks
                updated[hook.taskID] = next
                updateWebhooks(updated)
            }
        } catch {
            // The host may have retired the old URL before the connection failed.
            if webhooks[hook.taskID] == hook { subscribe() }
            throw error
        }
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        guard !unavailable, groups.indices.contains(path.section), groups[path.section].indices.contains(path.row) else { return nil }
        let task = groups[path.section][path.row]
        let id = task["id"]
        guard !pending.contains(id) else { return nil }
        var actions: [UIContextualAction] = []
        if task["threadMode"] != "new_thread", let thread = task["threadId"].string, onOpenThread != nil {
            let open = UIContextualAction(style: .normal, title: String(localized: "Open thread")) { [weak self] _, _, done in
                done(true)
                guard let self, self.task(id)?["threadId"].string == thread else { return }
                openWorkflowThread(thread, rpc: rpc, onOpen: onOpenThread)
            }
            open.image = UIImage(systemName: "bubble.left")
            actions.append(open)
        }
        if canOperate {
            let enabled = task["enabled"].bool == true
            if enabled || (task["blockedByPolicy"] == .null &&
                           (task["schedule"]["type"] != "webhook" || catalog?.webhookTasksAllowed != false)) {
                let toggle = UIContextualAction(style: .normal, title: enabled ? String(localized: "Pause") : String(localized: "Resume")) { [weak self] _, _, done in
                    guard let self else { done(false); return }
                    perform(task, method: "scheduledTasks.setEnabled", input: ["id": id, "enabled": .bool(!enabled)], done: done)
                }
                toggle.image = UIImage(systemName: enabled ? "pause" : "play")
                toggle.backgroundColor = .systemIndigo
                actions.append(toggle)
            }
            if ScheduleDraft.canRunNow(task) {
                let run = UIContextualAction(style: .normal, title: String(localized: "Run now")) { [weak self] _, _, done in
                    guard let self else { done(false); return }
                    perform(task, method: "scheduledTasks.runNow", input: ["id": id], done: done)
                }
                run.image = UIImage(systemName: "bolt")
                run.backgroundColor = .systemBlue
                actions.append(run)
            }
        }
        guard !actions.isEmpty else { return nil }
        let config = UISwipeActionsConfiguration(actions: actions)
        config.performsFirstActionWithFullSwipe = false
        return config
    }

    private func perform(_ task: JSON, method: String, input: JSON, done: @escaping (Bool) -> Void) {
        let id = task["id"]
        guard canOperate, !unavailable, self.task(id) == task, pending.insert(id).inserted else { done(false); return }
        Task {
            defer { pending.remove(id) }
            do {
                try await submit(method, input)
                done(true)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } catch {
                done(false)
                (navigationController?.topViewController as? SettingsList)?.failure(error.localizedDescription)
            }
        }
    }

    fileprivate func submit(_ method: String, _ input: JSON) async throws {
        let result = try await rpc.call(method, input)
        // A manual dispatch can fail even when the server successfully recorded the attempt.
        if method == "scheduledTasks.runNow", result["task"]["lastRunStatus"] == "failed" {
            throw RPCError(result["task"]["lastRunError"].string ?? String(localized: "Could not run the task."))
        }
    }

    private func open(_ task: JSON?) {
        guard task != nil || !projects.isEmpty else {
            failure(String(localized: "Add a project before you schedule a task."))
            return
        }
        navigationController?.pushViewController(ScheduledTaskViewController(list: self, task: task), animated: true)
    }
}

private final class ScheduledTaskViewController: SettingsList {
    private let list: ScheduledTasksViewController
    private var previousSchedules: [String: JSON] = [:]
    private var destinationTitle: String?
    private var draft: ScheduleDraft
    private var baseline: ScheduleDraft
    private let commandID = UUID().uuidString
    private enum Operation { case mutation, rotation }
    private var operation: Operation?
    private var busy: Bool { operation != nil }
    private var copyNotice: (changeCount: Int, expiry: Task<Void, Never>)?
    private var changed: Bool { draft != baseline }
    private var current: JSON? { draft.original.flatMap { list.task($0["id"]) } }
    private var webhooksAllowed: Bool {
        list.catalog?.webhookTasksAllowed != false && current?["blockedByPolicy"].string == nil
    }
    private var blockedWebhook: Bool {
        draft.enabled && draft.schedule["type"] == "webhook" && !webhooksAllowed
    }
    private var webhook: WebhookAddress? {
        guard list.canOperate, !list.unavailable, !blockedWebhook, draft.schedule["type"] == "webhook",
              let current, draft.canReplace(current), let id = current["id"].string else { return nil }
        return list.webhooks[id]
    }
    private var project: Project? { list.projects.first { $0.id == draft.projectID } }
    private var providers: [ChatProvider] { list.catalog?.forProject(draft.projectID).providers ?? [] }

    init(list: ScheduledTasksViewController, task: JSON?) {
        self.list = list
        let project = list.projects.first { $0.id == task?["projectId"].string } ?? list.projects.first
        draft = ScheduleDraft(task: task, project: project, catalog: list.catalog)
        baseline = draft
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = draft.original == nil ? String(localized: "New task") : String(localized: "Scheduled task")
        if list.canOperate {
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .save, primaryAction: UIAction { [weak self] _ in self?.save() })
        }
        render()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        receivedUpdate()
    }

    func receivedUpdate() {
        if let current, current["createdAt"] == draft.original?["createdAt"], !changed,
           presentedViewController == nil, navigationController?.topViewController === self {
            draft = ScheduleDraft(task: current, project: project, catalog: list.catalog)
            baseline = draft
            destinationTitle = nil
        }
        render()
    }

    private func render() {
        let removed = draft.original != nil && current == nil
        let conflict = !removed && !draft.canReplace(current)
        let canEdit = list.canOperate && !removed && !conflict && !list.unavailable
        isModalInPresentation = changed || busy
        navigationItem.backAction = changed || busy ? UIAction { [weak self] _ in self?.leave() } : nil
        navigationItem.rightBarButtonItem?.isEnabled = canEdit && !busy && changed && !blockedWebhook && draft.payload() != nil && project != nil
        tableView.isUserInteractionEnabled = !busy
        var next: [Section] = []
        if list.unavailable {
            next.append(Section(nil, [Row(String(localized: "Go back and reconnect before saving."), color: .systemOrange)]))
        }
        if removed { next.append(Section(nil, [Row(String(localized: "This task was removed."), color: .systemOrange)])) }
        if conflict {
            next.append(Section(nil, [Row(String(localized: "This task changed on another device."),
                                         detail: String(localized: "Reopen it to see the latest version."), color: .systemOrange)]))
        }
        let title = draft.title.isEmpty ? String(localized: "Add a title") : draft.title
        let prompt = draft.prompt.isEmpty ? String(localized: "Add a prompt") : draft.prompt
        next.append(Section(nil, [
            Row(title, symbol: "textformat", accessory: canEdit ? .disclosure : .none,
                action: canEdit ? { [weak self] in self?.editTitle() } : nil),
            Row(String(localized: "Prompt"), detail: canEdit ? String(prompt.prefix(280)) : prompt, symbol: "text.alignleft",
                accessory: canEdit ? .disclosure : .none, action: canEdit ? { [weak self] in self?.editPrompt() } : nil),
            Row(String(localized: "Enabled"), accessory: .toggle(draft.enabled, canEdit ? { [weak self] value in
                self?.draft.enabled = value
                self?.render()
            } : nil))
        ]))
        next.append(scheduleSection(canEdit))
        next.append(targetSection(canEdit))
        if let current { next.append(actions(current, canEdit: canEdit)) }
        sections = next
    }

    private func leave() {
        guard !busy else { return }
        let alert = UIAlertController(title: String(localized: "Discard changes?"), message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Keep editing"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Discard"), style: .destructive) { [weak self] _ in
            self?.navigationController?.popViewController(animated: true)
        })
        present(alert, animated: true)
    }

    private func editTitle() {
        field(String(localized: "Title"), text: draft.title) { [weak self] text in self?.draft.title = text }
    }

    private func field(_ title: String, text: String, number: Bool = false, save: @escaping (String) -> Void) {
        let alert = UIAlertController(title: title, message: nil, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = text
            field.accessibilityLabel = title
            if number { field.keyboardType = .decimalPad }
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Done"), style: .default) { [weak self, weak alert] _ in
            save(alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
            self?.render()
        })
        present(alert, animated: true)
    }

    private func editPrompt() {
        let page = UIViewController()
        page.title = String(localized: "Prompt")
        let editor = UITextView()
        editor.text = draft.prompt
        editor.accessibilityLabel = page.title
        editor.font = .preferredFont(forTextStyle: .body)
        editor.adjustsFontForContentSizeCategory = true
        editor.backgroundColor = .black
        editor.textContainerInset = .init(top: 12, left: 16, bottom: 12, right: 16)
        editor.translatesAutoresizingMaskIntoConstraints = false
        page.view.addSubview(editor)
        NSLayoutConstraint.activate([
            editor.leadingAnchor.constraint(equalTo: page.view.safeAreaLayoutGuide.leadingAnchor),
            editor.trailingAnchor.constraint(equalTo: page.view.safeAreaLayoutGuide.trailingAnchor),
            editor.topAnchor.constraint(equalTo: page.view.topAnchor),
            editor.bottomAnchor.constraint(equalTo: page.view.keyboardLayoutGuide.topAnchor)
        ])
        page.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak page] _ in page?.dismiss(animated: true) })
        page.navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self, weak page] _ in
            self?.draft.prompt = editor.text
            self?.render()
            page?.dismiss(animated: true)
        })
        present(UINavigationController(rootViewController: page), animated: true) { editor.becomeFirstResponder() }
    }

    private func menu(_ title: String, value: String, options: [(String, String)], enabled: Bool,
                      choose: @escaping (String) -> Void) -> Row {
        let label = options.first { $0.0 == value }?.1 ?? value
        guard enabled else { return Row(title, detail: label) }
        let menu = UIMenu(children: options.map { key, name in
            UIAction(title: name, state: key == value ? .on : .off) { [weak self] _ in
                choose(key)
                self?.render()
            }
        })
        return Row(title, accessory: .menu(label, menu))
    }

    private func targetSection(_ canEdit: Bool) -> Section {
        var rows: [Row] = []
        rows.append(menu(String(localized: "Project"), value: draft.projectID, options: list.projects.map { ($0.id, $0.title) },
                         enabled: canEdit && !draft.bound) { [weak self] value in
            guard let self, value != draft.projectID else { return }
            draft.projectID = value
            draft.selection = ScheduleDraft.defaultModel(project: project, catalog: list.catalog)
            draft.workspace = ["type": "worktree", "baseRef": "HEAD", "startFromOrigin": false]
        })
        let modes = [("new_thread", String(localized: "New thread each run")), ("continue", String(localized: "Continue conversation")),
                     ("fresh_session", String(localized: "New session in one thread"))]
        rows.append(menu(String(localized: "Thread"), value: draft.threadMode, options: modes, enabled: canEdit) { [weak self] value in
            self?.draft.threadMode = value
            if value == "new_thread" {
                self?.draft.chooseDestination(nil)
                self?.destinationTitle = nil
            }
        })
        if draft.threadMode != "new_thread" {
            let canPick = canEdit && list.workspace != nil
            let label = draft.bound ? (destinationTitle ?? String(localized: "Existing thread")) : String(localized: "Start on the first run")
            rows.append(Row(String(localized: "Destination"), detail: label, accessory: canPick ? .disclosure : .none,
                            action: canPick ? { [weak self] in self?.pickDestination() } : nil))
            if let id = draft.destinationID {
                rows.append(Row(String(localized: "Open thread"), symbol: "bubble.left", color: .systemBlue, accessory: .disclosure) { [weak self] in
                    guard let self else { return }
                    openWorkflowThread(id, rpc: list.rpc, onOpen: list.onOpenThread)
                })
            }
        }
        if draft.bound {
            return Section(String(localized: "Agent"), rows,
                           footer: String(localized: "Runs use the destination thread’s model and permissions. Deleting the thread also deletes this task."))
        }
        rows.append(Row(String(localized: "Workspace"), detail: NewWorkspacePicker.title(for: draft.workspace),
                        accessory: canEdit ? .disclosure : .none, action: canEdit ? { [weak self] in self?.pickWorkspace() } : nil))
        let provider = providers.first { $0.id == draft.selection?.instanceId }
        let model = provider?.models.first { $0.id == draft.selection?.model }
        rows.append(Row(String(localized: "Model"), detail: model?.name ?? draft.selection?.model ?? String(localized: "Choose a model"),
                        accessory: canEdit ? .disclosure : .none, action: canEdit ? { [weak self] in self?.pickModel() } : nil))
        for option in model?.options ?? [] {
            guard let model, let selection = draft.selection else { continue }
            let effort = model.promptOption?.id == option.id ? PromptEffort(draft.prompt) : .ordinary
            let chosen = model.resolvingPromptOptions(selection).options[option.id]
            let name = effort == .ordinary
                ? option.choices.first { $0.value == (chosen ?? option.defaultValue) }?.name ?? String(localized: "Default")
                : option.promptLabel
            guard canEdit else { rows.append(Row(option.name, detail: name)); continue }
            func action(_ title: String, _ value: JSON?) -> UIAction {
                UIAction(title: title, state: effort == .ordinary && value == chosen ? .on : .off) { [weak self, draft] _ in
                    guard let self, !busy, list.canOperate, !list.unavailable, draft == self.draft, draft.canReplace(current),
                          providers.first(where: { $0.id == selection.instanceId })?.models.contains(model) == true else { return }
                    switch effort {
                    case .body: failure(PromptEffort.warning); return
                    case .prefix(let count): self.draft.prompt = (draft.prompt as NSString).substring(from: count)
                    case .ordinary: break
                    }
                    self.draft.selection = model.resolvingPromptOptions(selection, includeDefaults: true)
                    self.draft.selection?.options[option.id] = value
                    render()
                }
            }
            let reset = action(String(localized: "Default"), nil)
            let choices = option.selectable.map { action($0.name, $0.value) }
            rows.append(Row(option.name, accessory: .menu(name, UIMenu(children: [reset] + choices))))
        }
        if provider?.supportsPlan == true {
            rows.append(Row(String(localized: "Plan mode"), accessory: .toggle(draft.selection?.interactionMode == "plan",
                canEdit ? { [weak self] value in
                    self?.draft.selection?.interactionMode = value ? "plan" : "default"
                    self?.render()
                } : nil)))
        }
        if let mode = draft.selection?.runtimeMode {
            let options = (provider?.runtimeModes ?? []).map { ($0, $0.replacingOccurrences(of: "-", with: " ").capitalized) }
            rows.append(menu(String(localized: "Permissions"), value: mode, options: options, enabled: canEdit && !options.isEmpty) { [weak self] value in
                self?.draft.selection?.runtimeMode = value
            })
        }
        let footer = draft.threadMode == "new_thread" ? nil :
            String(localized: "Deleting the destination thread also deletes this task.")
        return Section(String(localized: "Agent"), rows, footer: footer)
    }

    private func pickDestination() {
        guard let workspace = list.workspace else { return }
        let picker = ScheduledThreadPicker(workspace: workspace, projectID: draft.projectID, selected: draft.destinationID) { [weak self] thread in
            guard let self else { return }
            draft.chooseDestination(thread?.id)
            if draft.selection == nil, let thread {
                draft.selection = ProviderCatalog().selection(modelSelection: thread.modelSelection,
                                                              runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode)
            }
            destinationTitle = thread?.title
            render()
        }
        navigationController?.pushViewController(picker, animated: true)
    }

    private func pickWorkspace() {
        guard let project else { return }
        let picker = NewWorkspacePicker(rpc: list.rpc, project: project, selection: draft.workspace) { [weak self] value in
            self?.draft.workspace = value
            self?.render()
        }
        present(UINavigationController(rootViewController: picker), animated: true)
    }

    private func pickModel() {
        let picker = ModelPickerController(providers: providers, selection: draft.selection)
        picker.onSelect = { [weak self] provider, model in
            guard let self, draft.selection?.instanceId != provider.id || draft.selection?.model != model.id else { return }
            let old = draft.selection
            let mode = old.map { provider.runtimeModes.contains($0.runtimeMode) ? $0.runtimeMode : "approval-required" } ?? "approval-required"
            draft.selection = ChatSelection(instanceId: provider.id, model: model.id, runtimeMode: mode,
                                            interactionMode: provider.supportsPlan ? old?.interactionMode ?? "default" : "default")
            render()
        }
        present(UINavigationController(rootViewController: picker), animated: true)
    }

    private func scheduleSection(_ canEdit: Bool) -> Section {
        let schedule = draft.schedule
        let type = schedule["type"].string ?? ""
        let description = ScheduleDraft.description(schedule, zone: list.zone)
        let heading = String(localized: "Schedule")
        guard canEdit else { return Section(heading, [Row(description)]) }
        var options = [("fixed_time", String(localized: "Time of day")), ("interval", String(localized: "Interval")),
                       ("once", String(localized: "Once"))]
        if webhooksAllowed || type == "webhook" { options.append(("webhook", String(localized: "Webhook"))) }
        var rows = [menu(String(localized: "Trigger"), value: type, options: options, enabled: true) { [weak self] choice in
            guard let self, choice != type else { return }
            previousSchedules[type] = draft.schedule
            if let previous = previousSchedules[choice] { draft.schedule = previous; return }
            switch choice {
            case "once": draft.schedule = ["type": "once", "runAt": .string(Date().addingTimeInterval(3600).ISO8601Format())]
            case "interval": draft.schedule = ["type": "interval", "everyMs": 900000]
            case "webhook": draft.schedule = ["type": "webhook", "signature": .null]
            default: draft.schedule = ["type": "fixed_time", "timeOfDay": "09:00", "weekdays": [1, 2, 3, 4, 5]]
            }
        }]
        if type == "webhook" {
            if blockedWebhook {
                return Section(heading, rows, footer: String(localized: "This machine does not allow webhook tasks. Choose a different trigger or turn off the task to save."))
            }
            rows.append(Row(String(localized: "Webhook settings"), detail: String(localized: "Filters, repeated requests and delivery history"),
                            accessory: .disclosure) { [weak self] in
                guard let self else { return }
                let id = current?["schedule"]["type"] == "webhook" ? current?["id"].string : nil
                let editor = WebhookSettingsViewController(rpc: list.rpc, taskID: id, schedule: draft.schedule) { [weak self] schedule in
                    self?.draft.schedule = schedule
                    self?.render()
                }
                navigationController?.pushViewController(editor, animated: true)
            })
            let note: String
            if let hook = webhook {
                rows.append(contentsOf: webhookActions(hook))
                note = hook.reachability
            } else {
                note = current?["schedule"]["type"] == "webhook" ? String(localized: "Webhook URL unavailable.")
                    : String(localized: "Save the task to get its webhook URL.")
            }
            return Section(heading, rows, footer: note + "\n" + String(localized: "Use request fields such as {{body.issue.title}} in the prompt."))
        } else if type == "interval" {
            rows.append(Row(description, accessory: .disclosure) { [weak self] in
                let minutes = (schedule["everyMs"].double ?? 0) / 60_000
                let text = minutes.formatted(.number.grouping(.never).precision(.fractionLength(0...7)))
                self?.field(String(localized: "Minutes between runs"), text: text, number: true) { value in
                    guard let milliseconds = ScheduleDraft.interval(value) else {
                        self?.failure(String(localized: "Enter at least one minute."))
                        return
                    }
                    self?.draft.schedule["everyMs"] = .number(Double(milliseconds))
                }
            })
        } else {
            rows.append(Row(description, accessory: .disclosure) { [weak self] in self?.pickDate(once: type == "once") })
            if type == "fixed_time" {
                let weekdays = schedule["weekdays"].array?.compactMap(\.int) ?? []
                let days = weekdays.isEmpty ? Set(0...6) : Set(weekdays)
                let labels = Calendar.current.weekdaySymbols
                let menu = UIMenu(children: labels.enumerated().map { day, name in
                    UIAction(title: name, state: days.contains(day) ? .on : .off) { [weak self] _ in
                        let updated = days.symmetricDifference([day])
                        guard !updated.isEmpty else { return }
                        self?.draft.schedule["weekdays"] = .array(updated.sorted().map { .number(Double($0)) })
                        self?.render()
                    }
                })
                rows.append(Row(String(localized: "Weekdays"), accessory: .menu(String(localized: "Choose"), menu)))
            }
        }
        return Section(heading, rows)
    }

    private func webhookActions(_ hook: WebhookAddress) -> [Row] {
        let needsCopy = hook.revision.map(list.copies.needsCopy.contains) == true
        let copied = !needsCopy && copyNotice.map { $0.changeCount == UIPasteboard.general.changeCount } == true
        let title = needsCopy ? String(localized: "Copy new URL") : copied ? String(localized: "Copied") : String(localized: "Copy webhook URL")
        let symbol = needsCopy ? "exclamationmark.circle" : copied ? "checkmark.circle.fill" : "doc.on.doc"
        let copy = Row(title, detail: hook.origin, symbol: symbol, color: needsCopy ? .systemOrange : .systemBlue) { [weak self] in
            self?.copyWebhook(hook)
        }
        guard hook.revision != nil else {
            return [copy, Row(String(localized: "Update the host to rotate webhook URLs."), color: .secondaryLabel)]
        }
        let rotating = operation == .rotation
        let rotate = Row(rotating ? String(localized: "Rotating…") : String(localized: "Rotate URL"),
                         symbol: "arrow.triangle.2.circlepath", color: rotating ? .secondaryLabel : .systemRed) { [weak self] in
            self?.confirmRotation(hook)
        }
        return [copy, rotate]
    }

    private func copyWebhook(_ hook: WebhookAddress) {
        Task { [weak self, rpc = list.rpc] in
            let socket = await rpc.connectedSocketID
            guard let self, !busy, navigationController?.topViewController === self, viewIfLoaded?.window != nil else { return }
            guard socket == hook.subscription.socketID, webhook == hook,
                  let count = list.copyAddress(hook) else { webhookFailure(); return }
            copyNotice?.expiry.cancel()
            copyNotice = (count, Task { [weak self] in
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                self?.copyNotice = nil
                self?.render()
            })
            render()
            webhookFeedback(String(localized: "Copied"))
        }
    }

    private func confirmRotation(_ hook: WebhookAddress) {
        let alert = UIAlertController(title: String(localized: "Rotate webhook URL?"),
                                      message: String(localized: "The current URL stops working immediately."), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Rotate"), style: .destructive) { [weak self] _ in
            guard let self, !busy, navigationController?.topViewController === self, viewIfLoaded?.window != nil else { return }
            guard webhook == hook else { webhookFailure(); return }
            copyNotice?.expiry.cancel()
            copyNotice = nil
            operation = .rotation
            render()
            Task {
                defer { self.operation = nil; self.render() }
                do {
                    try await self.list.rotate(hook)
                    self.webhookFeedback(String(localized: "URL rotated. Copy the new URL."))
                } catch { self.webhookFailure() }
            }
        })
        present(alert, animated: true)
    }

    private func webhookFailure() {
        guard viewIfLoaded?.window != nil else { return }
        failure(String(localized: "Check the connection and reopen the task to get the current URL."))
    }

    private func webhookFeedback(_ message: String) {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        UIAccessibility.post(notification: .announcement, argument: message)
    }

    private func pickDate(once: Bool) {
        let page = UIViewController()
        page.view.backgroundColor = .black
        page.title = once ? String(localized: "Run at") : list.zone ?? String(localized: "Server time")
        let picker = UIDatePicker()
        picker.datePickerMode = once ? .dateAndTime : .time
        picker.preferredDatePickerStyle = .wheels
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "HH:mm"
        if once {
            picker.minimumDate = Date()
            if let date = draft.schedule["runAt"].workspaceDate { picker.date = date }
        } else {
            // A recurring wall time has no UTC offset. The server applies its own DST rules.
            picker.timeZone = formatter.timeZone
            if let date = formatter.date(from: draft.schedule["timeOfDay"].string ?? "") { picker.date = date }
        }
        picker.translatesAutoresizingMaskIntoConstraints = false
        page.view.addSubview(picker)
        NSLayoutConstraint.activate([
            picker.centerXAnchor.constraint(equalTo: page.view.centerXAnchor),
            picker.centerYAnchor.constraint(equalTo: page.view.safeAreaLayoutGuide.centerYAnchor)
        ])
        page.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak page] _ in page?.dismiss(animated: true) })
        page.navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self, weak page] _ in
            if once { self?.draft.schedule["runAt"] = .string(picker.date.ISO8601Format()) }
            else { self?.draft.schedule["timeOfDay"] = .string(formatter.string(from: picker.date)) }
            self?.render()
            page?.dismiss(animated: true)
        })
        let nav = UINavigationController(rootViewController: page)
        nav.sheetPresentationController?.detents = [.medium(), .large()]
        present(nav, animated: true)
    }

    private func actions(_ task: JSON, canEdit: Bool) -> Section {
        var rows: [Row] = []
        if let problem = task["blockedByPolicy"].string { rows.append(Row(problem, color: .systemOrange)) }
        if let next = Self.date(task["nextRunAt"]) { rows.append(Row(String(localized: "Next run"), detail: next)) }
        if let last = Self.date(task["lastRunAt"]) {
            rows.append(Row(String(localized: "Last run"), detail: [last, WorkflowContent.status(task["lastRunStatus"]), task["lastRunError"].string].compactMap { $0 }.joined(separator: " · ")))
        }
        if canEdit {
            if !changed, ScheduleDraft.canRunNow(task) {
                rows.append(Row(String(localized: "Run now"), symbol: "play", color: .systemBlue) { [weak self] in
                    self?.mutate("scheduledTasks.runNow", ["id": task["id"]], close: false)
                })
            }
            rows.append(Row(String(localized: "Delete task"), symbol: "trash", color: .systemRed) { [weak self] in
                let alert = UIAlertController(title: String(localized: "Delete task?"), message: task["title"].string, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
                alert.addAction(UIAlertAction(title: String(localized: "Delete"), style: .destructive) { [weak self] _ in
                    self?.mutate("scheduledTasks.delete", ["id": task["id"]], close: true)
                })
                self?.present(alert, animated: true)
            })
        }
        return Section(nil, rows)
    }

    private func save() {
        guard !blockedWebhook, var payload = draft.payload(), project != nil else { return }
        if draft.original != nil {
            guard let current else { return }
            var toggled = baseline
            toggled.enabled = draft.enabled
            if toggled == draft {
                mutate("scheduledTasks.setEnabled", ["id": current["id"], "enabled": .bool(draft.enabled)], close: true)
                return
            }
        }
        if draft.original == nil { payload["commandId"] = .string(commandID) }
        if draft.original?["schedule"]["type"] == "webhook", draft.schedule["type"] != "webhook" {
            let alert = UIAlertController(title: String(localized: "Replace the webhook?"),
                                          message: String(localized: "Requests to this webhook will no longer run the task."), preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: String(localized: "Replace"), style: .destructive) { [weak self] _ in
                self?.mutate("scheduledTasks.upsert", payload, close: true)
            })
            present(alert, animated: true)
        } else {
            mutate("scheduledTasks.upsert", payload, close: true)
        }
    }

    private func mutate(_ method: String, _ input: JSON, close: Bool) {
        guard list.canOperate, !list.unavailable, !busy, navigationController?.topViewController === self else { return }
        guard draft.canReplace(current) else {
            failure(String(localized: "This task changed on another device. Reopen it before editing."))
            return
        }
        operation = .mutation
        render()
        Task {
            defer { operation = nil; render() }
            do {
                try await list.submit(method, input)
                guard viewIfLoaded?.window != nil else { return }
                if close { navigationController?.popViewController(animated: true) }
                else { UINotificationFeedbackGenerator().notificationOccurred(.success) }
            } catch { failure(error.localizedDescription) }
        }
    }
}
