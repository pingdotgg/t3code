import UIKit

struct RecentChatID: Hashable {
    enum Target: Hashable {
        case thread(String)
        case draft(String)

        @MainActor init(_ chat: ChatController) {
            self = chat.threadID.map(Self.thread) ?? .draft(chat.draftID)
        }
    }

    let machine: String
    let target: Target

    static let limit = 8
    private static let key = "recentThreads"

    static func load(from defaults: UserDefaults) -> [Self] {
        let rows = defaults.array(forKey: key) as? [[String: String]] ?? []
        var seen = Set<Self>()
        return rows.prefix(limit).compactMap { row in
            guard let machine = row["machine"], !machine.isEmpty, let thread = row["thread"], !thread.isEmpty else { return nil }
            let id = Self(machine: machine, target: .thread(thread))
            return seen.insert(id).inserted ? id : nil
        }
    }

    // A local draft slot can be reused. Only server thread IDs survive a relaunch.
    static func save(_ ids: [Self], to defaults: UserDefaults) {
        let rows = ids.compactMap { id -> [String: String]? in
            guard case .thread(let thread) = id.target else { return nil }
            return ["machine": id.machine, "thread": thread]
        }
        if rows.isEmpty { defaults.removeObject(forKey: key) }
        else { defaults.set(rows, forKey: key) }
    }

    static func remove(machine: String, from defaults: UserDefaults = .standard) {
        save(load(from: defaults).filter { $0.machine != machine }, to: defaults)
    }
}

/// A scene owns one connection and navigation stack per enabled machine.
/// Changing the visible stack must never close another machine's socket.
@MainActor
final class WorkspaceSessions {
    private let defaults: UserDefaults
    var widgets: WorkspaceWidgets?
    private var disabled: Set<String>
    private(set) var saved: [SavedEnvironment] = []
    private(set) var machines: [WorkspaceController] = []
    private(set) weak var active: WorkspaceController?
    var sceneActive = false {
        didSet {
            for machine in machines { machine.updateConnectionActivity() }
            widgets?.restartRefresh()
        }
    }
    private(set) var recentThreads: [RecentChatID]
    // The first editor initializes UIKit's text input stack. It has no machine
    // or draft until a chat takes it, and is never reused after that.
    lazy var firstComposer: ComposerViewController? = ComposerViewController()
    private var inbox: MachinesViewController?
    private lazy var reviewRouting = ReviewRouting { [weak self] in self?.machines.map(\.rpc) ?? [] }
    private var singleMachine: Bool
    var configure: ((WorkspaceController) -> Void)?
    var onActivate: ((WorkspaceController, @escaping () -> Void) -> Void)?
    var onStatus: (() -> Void)?

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        disabled = Set(defaults.stringArray(forKey: "disabledEnvironments") ?? [])
        singleMachine = defaults.bool(forKey: "showOneMachine")
        recentThreads = RecentChatID.load(from: defaults)
    }

    private func makeInbox() -> MachinesViewController {
        let inbox = MachinesViewController(defaults: defaults)
        inbox.onMachine = { [weak self] id in self?.select(id, combined: false) { $0.show(.primary) } }
        inbox.onThread = { [weak self] id, target in
            guard let self, let next = machine(id) else { return }
            if active !== next, active?.isCollapsed == true, next.viewIfLoaded?.window == nil {
                next.prepareInboxSelection(target)
                select(id)
            } else {
                select(id) { $0.openThread(target, fromList: true) }
            }
        }
        inbox.onCompose = { [weak self] in self?.compose() }
        return inbox
    }

    func isEnabled(_ id: String) -> Bool { !disabled.contains(id) }
    func machine(_ id: String) -> WorkspaceController? { machines.first { $0.environment.id == id } }
    var preferred: WorkspaceController? {
        defaults.string(forKey: "activeEnvironment").flatMap(machine) ?? machines.first
    }

    func restore(_ saved: [SavedEnvironment], preparingLaunch: Bool = false) {
        self.saved = saved
        disabled.formIntersection(saved.map(\.id))
        restoreLastSelection()
        reconcile(preparingLaunch: preparingLaunch)
    }

    // Older builds saved a second chat separately. Keep the last active thread
    // on upgrade. Drafts and reading positions already belong to each machine.
    private func restoreLastSelection() {
        guard let data = defaults.data(forKey: "openThreadPair") else { return }
        defer { defaults.removeObject(forKey: "openThreadPair") }
        guard let pair = try? PropertyListDecoder().decode([String: String].self, from: data),
              pair["lastUsed"] == "second", let main = pair["mainMachine"],
              defaults.string(forKey: "activeEnvironment") == main,
              defaults.string(forKey: "openThread/" + main) == pair["mainThread"],
              let machine = pair["sideMachine"], let thread = pair["sideThread"],
              isEnabled(machine), saved.contains(where: { $0.id == machine }) else { return }
        defaults.set(machine, forKey: "activeEnvironment")
        defaults.set(thread, forKey: "openThread/" + machine)
    }

    func save(_ environment: SavedEnvironment, reconnect: Bool = false) {
        saved.removeAll { $0.id == environment.id }
        saved.insert(environment, at: 0)
        disabled.remove(environment.id)
        reconcile(reconnect: reconnect ? environment.id : nil)
    }

    func setEnabled(_ id: String, _ enabled: Bool) {
        guard saved.contains(where: { $0.id == id }), enabled != isEnabled(id) else { return }
        if enabled { disabled.remove(id) } else { disabled.insert(id) }
        reconcile()
    }

    private func reconcile(reconnect: String? = nil, preparingLaunch: Bool = false) {
        defaults.set(disabled.sorted(), forKey: "disabledEnvironments")
        var retained: [String: WorkspaceController] = [:]
        for old in machines {
            let id = old.environment.id
            let replacement = saved.first { $0.id == id }
            if isEnabled(id), replacement == old.preferredEnvironment, reconnect != id {
                retained[id] = old
                continue
            }
            // Removal already erased this machine's local data. On reconnect,
            // finish saving before the replacement reads its bookmarks.
            if replacement != nil { old.saveReadingPosition() }
            old.stop()
        }
        if retained.count != machines.count {
            active?.setInbox(nil)
            inbox = nil
        }
        func make(_ environment: SavedEnvironment, preparingLaunch: Bool = false) -> WorkspaceController {
            let controller = WorkspaceController(environment: environment, preparingLaunch: preparingLaunch,
                                                 reviewRouting: reviewRouting)
            controller.sessions = self
            configure?(controller)
            return controller
        }
        let enabled = saved.filter { isEnabled($0.id) }
        if preparingLaunch, machines.isEmpty {
            // Start the preferred preview before building any other machine's split view.
            let id = defaults.string(forKey: "activeEnvironment")
            if let first = enabled.first(where: { $0.id == id }) ?? enabled.first {
                retained[first.id] = make(first, preparingLaunch: true)
            }
        }
        machines = enabled.map { retained[$0.id] ?? make($0) }
        let count = recentThreads.count
        recentThreads.removeAll { machine($0.machine)?.environment.permissions.contains("orchestration:read") != true }
        if recentThreads.count != count { RecentChatID.save(recentThreads, to: defaults) }
        active?.visibleWorkspace.chat?.viewIfLoaded?.setNeedsLayout()
        for machine in machines {
            // Use saved names even if a same-name machine is off or Connect falls back to a direct route.
            let identity = MachineInbox.identity(machine.preferredEnvironment, among: saved)
            machine.machineHeading = machines.count > 1 || identity.name != machine.preferredEnvironment.name ? identity : nil
            machine.updateConnectionActivity()
            machine.start()
            for chat in machine.openChats where chat.isViewLoaded { chat.updateHeading() }
        }
        updateInbox()
        active?.visibleWorkspace.palette?.refreshSources(machines)
        widgets?.reset()
        onStatus?()
    }

    func stop() {
        active?.setInbox(nil)
        inbox = nil
        active = nil
        for machine in machines { machine.stop() }
        machines.removeAll()
        recentThreads.removeAll()
        widgets = nil
    }

    func forgetThread(_ id: String, in environmentID: String) {
        guard let index = recentThreads.firstIndex(of: .init(machine: environmentID, target: .thread(id))) else { return }
        recentThreads.remove(at: index)
        RecentChatID.save(recentThreads, to: defaults)
        active?.visibleWorkspace.chat?.viewIfLoaded?.setNeedsLayout()
    }

    func finishDraft(_ id: String, sentTo thread: String? = nil) {
        guard let index = recentThreads.firstIndex(where: { $0.target == .draft(id) }) else { return }
        let draft = recentThreads.remove(at: index)
        machine(draft.machine)?.recentFiles[id] = nil
        if let thread {
            let next = RecentChatID(machine: draft.machine, target: .thread(thread))
            if !recentThreads.contains(next) { recentThreads.insert(next, at: index) }
            RecentChatID.save(recentThreads, to: defaults)
            machine(draft.machine)?.refreshThreadHistory()
        }
        active?.visibleWorkspace.chat?.viewIfLoaded?.setNeedsLayout()
    }

    func recordSelection(in workspace: WorkspaceController) {
        // Each machine restores its own chat, even when another machine is on screen.
        guard active?.visibleWorkspace === workspace, machine(workspace.environment.id) === workspace,
              workspace.inboxDestination == nil else { return }
        let id = workspace.recentChatID
        guard recentThreads.first != id else { return }
        // A new chat can have an edited file before it has a message.
        if let previous = recentThreads.first, case .draft(let key) = previous.target,
           machine(previous.machine)?.recentDraft(key) == nil {
            recentThreads.removeFirst()
            machine(previous.machine)?.recentFiles[key] = nil
        }
        guard let id else { return }
        recentThreads.removeAll { $0 == id }
        recentThreads.insert(id, at: 0)
        if recentThreads.count > RecentChatID.limit {
            let removed = recentThreads.removeLast()
            if case .draft(let key) = removed.target { machine(removed.machine)?.recentFiles[key] = nil }
        }
        RecentChatID.save(recentThreads, to: defaults)
        workspace.refreshThreadHistory()
        workspace.chat?.viewIfLoaded?.setNeedsLayout()
    }

    func display(_ controller: WorkspaceController?) {
        let restoring = active == nil ? controller?.restoringThreadID : nil
        if active !== controller {
            if let active {
                active.visibleWorkspace.chat?.rememberFocus()
                recordSelection(in: active.visibleWorkspace)
            }
            active?.releaseInbox(to: controller)
        }
        active = controller
        defaults.set(controller?.environment.id, forKey: "activeEnvironment")
        updateInbox()
        if let controller, let restoring {
            controller.threadList.revealSelection(.init(machine: controller.environment.id, target: .thread(restoring)))
        }
    }

    private func updateInbox() {
        guard let active, machines.contains(active) else { return }
        if machines.count > 1 && !singleMachine {
            let inbox = self.inbox ?? makeInbox()
            self.inbox = inbox
            inbox.configure(active: active, machines: machines)
            active.setInbox(inbox)
        } else {
            active.sidebar.allMachines = machines.count > 1
                ? UIAction(title: String(localized: "All machines"), image: UIImage(systemName: "network")) { [weak self] _ in
                    self?.showAll()
                } : nil
            active.setInbox(nil)
        }
        updatePicker()
    }

    func changed(_ machine: WorkspaceController, status: Bool = false) {
        widgets?.changed()
        active?.visibleWorkspace.palette?.refreshSources(machines, changed: machine)
        active?.inbox?.machineChanged(machine)
        updatePicker()
        if status {
            if machine !== active { active?.inbox?.updateButtons() }
            onStatus?()
        }
    }

    func select(_ id: String, combined: Bool? = nil, then: @escaping (WorkspaceController) -> Void = { _ in }) {
        guard let target = machine(id) else { return }
        if !target.connected { target.wake() }
        let wasSingle = singleMachine
        if let combined {
            singleMachine = !combined
            if singleMachine != wasSingle { defaults.set(singleMachine, forKey: "showOneMachine") }
        }
        if target === active, target.presentedViewController == nil {
            if singleMachine != wasSingle { updateInbox() }
            then(target)
            return
        }
        onActivate?(target) { then(target) }
    }

    func showAll() {
        guard let active else { return }
        guard machines.count > 1 else { active.onSettings?(); return }
        select(active.environment.id, combined: true) { $0.show(.primary) }
    }

    private var preferredFirst: [WorkspaceController] {
        guard let active else { return machines }
        return [active] + machines.filter { $0 !== active }
    }

    private func updatePicker() {
        guard let navigation = active?.presentedViewController as? UINavigationController,
              let picker = navigation.topViewController as? MachineCompose,
              active?.inbox != nil || picker.isCopying else { return }
        picker.configure(machines: preferredFirst)
    }

    func compose() {
        guard let active else { return }
        let picker = MachineCompose(machines: preferredFirst) { [weak self] id, action in
            self?.select(id, then: action)
        }
        let nav = UINavigationController(rootViewController: picker)
        active.placeSheet(nav)
        active.present(nav, animated: true)
    }
}
