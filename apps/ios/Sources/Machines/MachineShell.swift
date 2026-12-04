import Foundation

// Secondary machines only lend their shell to the inbox. Leave the workspace's disk cache untouched.
actor MachineShell {
    private let rpc: RPCClient
    private var projection: ShellProjection?
    private var flush: Task<Void, Never>?

    init(rpc: RPCClient) { self.rpc = rpc }

    func follow(_ display: @escaping @MainActor @Sendable (ShellSnapshot) -> Void) async throws {
        defer { flush?.cancel(); flush = nil }
        let stream = try await rpc.stream("orchestration.subscribeShell", [
            "omitIdleSubagents": true, "omitOlderSettled": true
        ])
        for try await update in stream {
            try Task.checkCancellation()
            if update["kind"] == "snapshot" && update["resolvedRepositoryIdentityRoots"] == .null {
                let state = try ShellProjection(snapshot: update["snapshot"])
                projection = state
                await display(state.snapshot)
            } else if projection?.apply(update) == true, flush == nil {
                flush = Task {
                    do { try await Task.sleep(for: .milliseconds(90)) } catch { return }
                    flush = nil
                    if let projection { await display(projection.snapshot) }
                }
            }
        }
    }

    func search(_ query: String) async throws -> [ThreadSummary] {
        var payload: JSON = ["query": .string(String(query.prefix(200)))]
        if let before = projection?.searchBefore { payload["olderSettledBefore"] = .string(before) }
        let response = try await rpc.call("orchestration.searchThreads", payload)
        return projection?.matches(response) ?? []
    }
}

@MainActor final class MachineFeed {
    let machine: SavedEnvironment
    private let name: String
    private let rpc: RPCClient
    private let active: WorkspaceData?
    private let remote: MachineShell?
    private let changed: () -> Void
    private var subscriptions: [Task<Void, Never>] = []
    private var search: Task<Void, Never>?
    private var render: Task<Void, Never>?
    private var wake: Task<Void, Never>?
    private var status = RPCClient.Status.connecting
    private var failure: String?
    private var searchFailure: String?
    private var live: ShellSnapshot?
    private var saved: ShellSnapshot?
    private var tags: SidebarTags
    private var receivedSettings = false
    private var query = ""
    private var matches: [ThreadSummary] = []
    private(set) var inbox = MachineInbox()

    init(machine: SavedEnvironment, name: String, active: (WorkspaceData, RPCClient)?, changed: @escaping () -> Void) {
        self.machine = machine
        self.name = name
        self.active = active?.0
        let rpc = active?.1 ?? RPCClient(environmentID: machine.id)
        self.rpc = rpc
        remote = active == nil ? MachineShell(rpc: rpc) : nil
        tags = SidebarTags.load(for: machine.id)
        self.changed = changed
    }

    func stop() {
        guard !subscriptions.isEmpty else { return }
        for task in subscriptions { task.cancel() }
        subscriptions.removeAll()
        search?.cancel()
        render?.cancel()
        wake?.cancel()
        if remote != nil { Task { [rpc] in await rpc.close() } }
    }

    deinit {
        for task in subscriptions { task.cancel() }
        search?.cancel()
        render?.cancel()
        wake?.cancel()
        if remote != nil, !subscriptions.isEmpty { Task { [rpc] in await rpc.close() } }
    }

    private var online: Bool {
        status == .connected && live != nil && failure == nil && tags.hidden != nil && (active != nil || receivedSettings)
    }
    var notice: String? {
        if let failure { return failure }
        switch status {
        case .disconnected(let message, _): return message
        case .closed: return String(localized: "Disconnected")
        case .connecting: return String(localized: "Connecting…")
        case .connected: break
        }
        if !online { return String(localized: "Loading threads…") }
        if let searchFailure { return searchFailure }
        if search != nil { return String(localized: "Searching messages…") }
        return nil
    }

    func start() {
        guard subscriptions.isEmpty else { return }
        subscriptions.append(Task { [weak self, rpc] in
            for await status in await rpc.statusUpdates() {
                guard !Task.isCancelled, let self else { return }
                let wasOnline = online
                self.status = status
                if case .disconnected = status { receivedSettings = false }
                if !online { await readCache() }
                guard !Task.isCancelled else { return }
                if online != wasOnline { searchMessages() }
                refresh()
            }
        })
        subscriptions.append(Task { [weak self, active, remote] in
            do {
                if let active {
                    for try await value in await active.shell() {
                        guard !Task.isCancelled else { return }
                        self?.receive(value)
                    }
                } else if let remote {
                    try await remote.follow { [weak self] value in self?.receive(value) }
                }
            } catch { self?.failed(error) }
        })
        if remote != nil {
            subscriptions.append(Task { [weak self, rpc] in
                do {
                    let stream = try await rpc.stream("subscribeServerConfig", [
                        "omitKeybindings": true, "workspaceSnapshotsOnDemand": true, "providerCatalogsOnDemand": true
                    ])
                    for try await event in stream {
                        guard !Task.isCancelled, let self else { return }
                        let settings: JSON
                        switch event["type"] {
                        case "snapshot": settings = event["config"]["settings"]
                        case "settingsUpdated": settings = event["payload"]["settings"]
                        default: continue
                        }
                        setTags(SidebarTags.hiddenTags(settings: settings))
                    }
                } catch { self?.failed(error) }
            })
        }
    }

    func reloadActiveTags() {
        guard active != nil else { return }
        setTags(SidebarTags.load(for: machine.id).hidden)
    }

    private func setTags(_ next: Set<String>?) {
        let wasOnline = online
        let previous = tags.hidden
        receivedSettings = true
        tags.hidden = next
        guard previous != next || wasOnline != online else { return }
        if wasOnline != online { searchMessages() }
        inbox = MachineInbox()
        changed()
        refresh()
    }

    private func readCache() async {
        let value = await WorkspaceCache.shared.shell(.init(machine.id))
        guard !Task.isCancelled else { return }
        saved = value
    }

    private func receive(_ snapshot: ShellSnapshot) {
        guard !Task.isCancelled else { return }
        let wasOnline = online
        if snapshot.isCached { saved = snapshot }
        else { live = snapshot }
        if wasOnline != online { searchMessages() }
        refresh()
    }

    private func failed(_ error: Error) {
        guard !Task.isCancelled else { return }
        failure = error.localizedDescription
        searchMessages()
        refresh()
    }

    func filter(_ text: String) {
        guard query != text else { return }
        query = text
        searchMessages()
        refresh()
    }

    private func searchMessages() {
        search?.cancel()
        search = nil
        matches = []
        searchFailure = nil
        guard online, query.count >= 2 else { return }
        search = Task { [weak self, query, active, remote] in
            do {
                try await Task.sleep(for: .milliseconds(180))
                let result: [ThreadSummary]
                if let active { result = try await active.search(query) }
                else { result = try await remote?.search(query) ?? [] }
                guard !Task.isCancelled else { return }
                self?.matches = result
            } catch {
                guard !Task.isCancelled else { return }
                self?.searchFailure = error.localizedDescription
            }
            self?.search = nil
            self?.refresh()
        }
    }

    private func refresh() {
        render?.cancel()
        wake?.cancel()
        let shell = (online ? live : saved) ?? ShellSnapshot()
        render = Task { [weak self, machine, name, tags, query, matches] in
            let next = await MachineInbox.build(machine: machine, shell: shell, tags: tags, query: query, matches: matches, name: name)
            guard !Task.isCancelled, let self else { return }
            inbox = next
            if let date = next.nextWake {
                wake = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(max(0.01, date.timeIntervalSinceNow))) } catch { return }
                    self?.refresh()
                }
            }
            changed()
        }
    }
}
