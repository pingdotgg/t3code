import UIKit

/// A scene owns one connection and navigation stack per enabled machine.
/// Changing the visible stack must never close another machine's socket.
@MainActor
final class WorkspaceSessions {
    private let defaults: UserDefaults
    private var disabled: Set<String>
    private(set) var saved: [SavedEnvironment] = []
    private(set) var machines: [WorkspaceController] = []
    private(set) weak var active: WorkspaceController?
    private var inbox: MachinesViewController?
    private var singleMachine: Bool
    private var pair: WorkspacePair? {
        didSet { if pair != oldValue { WorkspacePair.save(pair, in: defaults) } }
    }
    private var awaitingPair: Bool
    private(set) var restoringPair: Task<Void, Never>?
    var configure: ((WorkspaceController) -> Void)?
    var onActivate: ((WorkspaceController, @escaping () -> Void) -> Void)?
    var onStatus: (() -> Void)?

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        disabled = Set(defaults.stringArray(forKey: "disabledEnvironments") ?? [])
        singleMachine = defaults.bool(forKey: "showOneMachine")
        pair = WorkspacePair.load(from: defaults)
        awaitingPair = pair != nil
    }

    private func makeInbox() -> MachinesViewController {
        let inbox = MachinesViewController()
        inbox.onMachine = { [weak self] id in self?.select(id, combined: false) { $0.show(.primary) } }
        inbox.onThread = { [weak self] id, target in self?.select(id) { $0.openThread(target) } }
        inbox.onCompose = { [weak self] in self?.compose() }
        inbox.onSettings = { [weak self] in self?.active?.onSettings?() }
        return inbox
    }

    func isEnabled(_ id: String) -> Bool { !disabled.contains(id) }
    func machine(_ id: String) -> WorkspaceController? { machines.first { $0.environment.id == id } }
    var preferred: WorkspaceController? {
        defaults.string(forKey: "activeEnvironment").flatMap(machine) ?? machines.first
    }

    func restore(_ saved: [SavedEnvironment]) {
        self.saved = saved
        disabled.formIntersection(saved.map(\.id))
        reconcile()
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

    private func reconcile(reconnect: String? = nil) {
        defaults.set(disabled.sorted(), forKey: "disabledEnvironments")
        var retained: [String: WorkspaceController] = [:]
        for old in machines {
            let id = old.environment.id
            let replacement = saved.first { $0.id == id }
            if isEnabled(id), replacement == old.environment, reconnect != id {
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
        machines = saved.filter { isEnabled($0.id) }.map { environment in
            if let existing = retained[environment.id] { return existing }
            let controller = WorkspaceController(environment: environment)
            controller.sessions = self
            configure?(controller)
            return controller
        }
        if let pair, machine(pair.mainMachine) == nil || machine(pair.sideMachine) == nil {
            awaitingPair = false
            self.pair = nil
        }
        for machine in machines {
            machine.start()
            for chat in machine.openChats where chat.isViewLoaded { chat.updateHeading() }
        }
        updateInbox()
        onStatus?()
    }

    func stop() {
        restoringPair?.cancel()
        active?.setInbox(nil)
        inbox = nil
        active = nil
        for machine in machines { machine.stop() }
        machines.removeAll()
    }

    func display(_ controller: WorkspaceController?) {
        if active !== controller { active?.setInbox(nil) }
        active = controller
        defaults.set(controller?.environment.id, forKey: "activeEnvironment")
        updateInbox()
        if let controller, controller.environment.id != pair?.mainMachine { pairChanged() }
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
        active?.inbox?.machineChanged(machine)
        updatePicker()
        if awaitingPair, active?.chat == nil || active?.chat?.threadID == pair?.mainThread {
            restorePairIfNeeded()
        } else if machine === active || machine === active?.besideMachine {
            pairChanged()
        }
        if status { onStatus?() }
    }

    func pairChanged() {
        guard let active, machine(active.environment.id) === active else { return }
        awaitingPair = false
        guard let main = active.chat?.threadID,
              let side = active.sideChat ?? active.besideMachine?.chat, let thread = side.threadID else {
            pair = nil
            return
        }
        pair = WorkspacePair(mainMachine: active.environment.id, mainThread: main,
                             sideMachine: side.environment.id, sideThread: thread, lastUsed: active.paneToRestore)
    }

    func cancelPairRestore() {
        guard awaitingPair else { return }
        awaitingPair = false
        restoringPair?.cancel()
        pair = nil
    }

    // The main selection, the second shell and the initial layout can arrive in any order.
    // Recheck after the layout pass and after any lookup so explicit navigation wins.
    func restorePairIfNeeded() {
        guard awaitingPair, restoringPair == nil, let pair, let active, let other = machine(pair.sideMachine),
              canRestore(pair, in: active, beside: other),
              readyToRestore(active.chat == nil ? active : other) else { return }
        restoringPair = Task { [weak self] in
            guard let self else { return }
            defer { restoringPair = nil }
            guard canRestore(pair, in: active, beside: other) else { return }
            if active.chat == nil {
                guard let main = await restoreThread(pair.mainThread, on: active),
                      canRestore(pair, in: active, beside: other) else { return }
                if active.chat == nil { active.open(main) }
            }
            guard active.chat?.threadID == pair.mainThread, readyToRestore(other),
                  let row = await restoreThread(pair.sideThread, on: other),
                  canRestore(pair, in: active, beside: other), active.chat?.threadID == pair.mainThread else { return }
            awaitingPair = false
            active.restorePair(row, on: other, lastUsed: pair.lastUsed)
        }
    }

    private func readyToRestore(_ machine: WorkspaceController) -> Bool {
        machine.receivedShell && machine.environment.permissions.contains("orchestration:read") &&
            (machine.sidebar.hasTagSettings || machine.sidebar.tagSettingsUnavailable)
    }

    // Either conversation can be an older settled thread or an idle child omitted from the shell.
    static func savedThread(_ id: String, in snapshot: ShellSnapshot, connected: Bool,
                            lookup: (String) async throws -> ThreadSummary) async throws -> ThreadSummary? {
        guard !snapshot.isCached || snapshot.cachedThreadIDs.contains(id) else { return nil }
        if let local = snapshot.threads.first(where: { $0.id == id }) { return local }
        guard connected, !snapshot.isCached else { return nil }
        return try await lookup(id)
    }

    private func restoreThread(_ id: String, on owner: WorkspaceController) async -> ThreadSummary? {
        do {
            let result = try await Self.savedThread(id, in: owner.snapshot, connected: owner.connected) { id in
                let fetched = try await owner.data.lookupThread(id)
                return owner.snapshot.threads.first(where: { $0.id == id }) ?? fetched
            }
            guard let row = result, machine(owner.environment.id) === owner else { return nil }
            guard row.archivedAt == nil, owner.project(row.projectId) != nil,
                  !owner.sidebar.visibleThreads([row]).isEmpty else {
                if !owner.snapshot.isCached { cancelPairRestore() }
                return nil
            }
            return row
        } catch WorkspaceReadError.deletedThread {
            if machine(owner.environment.id) === owner { cancelPairRestore() }
            return nil
        } catch { return nil }
    }

    private func canRestore(_ pair: WorkspacePair, in root: WorkspaceController, beside other: WorkspaceController) -> Bool {
        awaitingPair && self.pair == pair && active === root && machine(pair.mainMachine) === root &&
            machine(pair.sideMachine) === other &&
            (root.chat == nil ? root.savedThreadID : root.chat?.threadID) == pair.mainThread &&
            (root !== other || pair.mainThread != pair.sideThread) && root.viewIfLoaded?.window != nil &&
            root.presentedViewController == nil && !root.hasInspector &&
            (root === other || (other.parent == nil && other.parentMachine == nil))
    }

    func select(_ id: String, combined: Bool? = nil, then: @escaping (WorkspaceController) -> Void = { _ in }) {
        guard let target = machine(id) else { return }
        if let combined {
            singleMachine = !combined
            defaults.set(singleMachine, forKey: "showOneMachine")
            if target === active, target.presentedViewController == nil || target.hasChatPair {
                updateInbox()
                if let sheet = target.presentedViewController as? UINavigationController, target.ownsInspector(sheet) {
                    target.returnFromSecondChat()
                    if sheet.transitionCoordinator?.animate(alongsideTransition: nil, completion: { [weak self] _ in
                        if self?.active === target { then(target) }
                    }) == true { return }
                } else if target.presentedViewController != nil {
                    target.dismiss(animated: false) { [weak self] in
                        if self?.active === target { then(target) }
                    }
                    return
                }
                then(target)
                return
            }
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
        guard let picker = active?.presentedViewController?.children.first as? MachineCompose else { return }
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
