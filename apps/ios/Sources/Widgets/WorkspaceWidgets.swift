import ActivityKit
import UIKit
import WidgetKit

@MainActor
final class WorkspaceWidgets {
    enum Surface: String, CaseIterable {
        case agents, usage, live

        var title: String {
            switch self {
            case .agents: String(localized: "Agent activity")
            case .usage: String(localized: "Subscription usage")
            case .live: String(localized: "Live Activities")
            }
        }
    }

    private static let settingsKey = "enabledWidgets"
    private static let targetsKey = "widgetThreads"
    private let defaults: UserDefaults
    private weak var sessions: WorkspaceSessions?
    private let store: WidgetStore
    private(set) var enabled: Set<Surface>
    private var pending: Task<Void, Never>?
    private var dirty = false
    private var heartbeat: Task<Void, Never>?
    private var refreshes: [String: Task<Void, Never>] = [:]
    private var checked: [String: Date] = [:]
    private var startedActivity = false
    private var activityState: AgentActivity.ContentState?
    private var activityDate = Date.distantPast
    private var restored = false

    init?(sessions: WorkspaceSessions, defaults: UserDefaults = .standard) {
        guard let file = WidgetSnapshot.file else { return nil }
        self.sessions = sessions
        self.defaults = defaults
        store = WidgetStore(file: file)
        enabled = Set((defaults.stringArray(forKey: Self.settingsKey) ?? []).compactMap(Surface.init))
    }

    var liveAvailable: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    func set(_ surface: Surface, enabled value: Bool) {
        guard value != enabled.contains(surface) else { return }
        if value { enabled.insert(surface) } else { enabled.remove(surface) }
        defaults.set(enabled.map(\.rawValue).sorted(), forKey: Self.settingsKey)
        if surface == .usage {
            for machine in sessions?.machines ?? [] { machine.subscribeToConfiguration() }
        }
        reset(changedSetting: true)
    }

    func reset(changedSetting: Bool = false) {
        restored = true
        guard !enabled.isEmpty || changedSetting else { return }
        pending?.cancel()
        pending = nil
        for task in refreshes.values { task.cancel() }
        refreshes.removeAll()
        checked = checked.filter { sessions?.machine($0.key) != nil }
        schedule(immediate: changedSetting || sessions?.machines.isEmpty == true)
        restartRefresh()
    }

    func restartRefresh() {
        heartbeat?.cancel()
        guard restored, !enabled.isEmpty, sessions?.sceneActive == true else { return }
        if pending == nil { changed() }
        heartbeat = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(300)) } catch { return }
                guard let self else { return }
                self.changed()
            }
        }
    }

    func changed() {
        guard restored, !enabled.isEmpty, sessions?.sceneActive == true else { return }
        guard pending == nil else { dirty = true; return }
        schedule(immediate: false)
    }

    private func schedule(immediate: Bool) {
        pending = Task { [weak self] in
            // Bound work during streams without deferring the update indefinitely.
            if !immediate { try? await Task.sleep(for: .milliseconds(350)) }
            guard !Task.isCancelled, let self, let sessions else { return }
            defer {
                if !Task.isCancelled {
                    pending = nil
                    if dirty { changed() }
                }
            }
            dirty = false
            let now = Date()
            let wantsAgents = enabled.contains(.agents) || enabled.contains(.live)
            let wantsLimits = enabled.contains(.usage)
            let sources = sessions.machines.compactMap { host -> WidgetContents.Machine? in
                let environment = host.environment
                guard environment.permissions.contains("orchestration:read") else { return nil }
                let limits = wantsLimits && environment.permissions.contains("diagnostics:read")
                if limits && host.shellReady && host.catalogReady && sessions.sceneActive { self.refresh(host, now: now) }
                let show = wantsAgents && host.shellReady && host.catalogReady && !host.snapshot.isCached
                return .init(id: environment.id, name: environment.name,
                             threads: show ? host.snapshot.threads : nil, hiddenTags: host.catalog?.hiddenThreadTags ?? [],
                             limits: limits && host.catalogReady ? host.configuration?.usage : nil, canReadLimits: limits)
            }
            let result = await WidgetContents.prepare(sources, now: now)
            guard !Task.isCancelled else { return }
            let snapshot = WidgetSnapshot(date: now, agents: enabled.contains(.agents) ? result.agents : nil,
                                          usage: wantsLimits ? result.usage : nil)
            if defaults.dictionary(forKey: Self.targetsKey) as? [String: [String]] != result.destinations {
                defaults.set(result.destinations, forKey: Self.targetsKey)
            }
            await store.publish(snapshot)
            guard !Task.isCancelled else { return }
            if enabled.contains(.live) || startedActivity || activityState != nil {
                await updateActivity(enabled.contains(.live) ? result.agents : nil, at: now)
            }
        }
    }

    private func refresh(_ host: WorkspaceController, now: Date) {
        let id = host.environment.id
        guard refreshes[id] == nil, now.timeIntervalSince(checked[id] ?? .distantPast) >= 300 else { return }
        checked[id] = now
        refreshes[id] = Task { [weak self, rpc = host.rpc] in
            _ = try? await rpc.call("server.refreshProviders", ["limitsOnly": true, "omitProviders": true])
            if !Task.isCancelled { self?.refreshes[id] = nil }
        }
    }

    private func updateActivity(_ state: AgentActivity.ContentState?, at now: Date) async {
        guard state != activityState || now.timeIntervalSince(activityDate) >= 300 else { return }
        activityState = state
        activityDate = now
        let existing = Activity<AgentActivity>.activities
        guard let state, state.active > 0 else {
            startedActivity = false
            for item in existing { await item.end(nil, dismissalPolicy: .immediate) }
            return
        }
        let content = ActivityContent(state: state, staleDate: now.addingTimeInterval(WidgetSnapshot.lifetime))
        if let current = existing.first {
            if state != current.content.state || (current.content.staleDate ?? .distantPast).timeIntervalSince(now) <= 300 {
                await current.update(content)
            }
            startedActivity = true
        } else if !startedActivity, liveAvailable {
            // Respect a dismissal until this batch of work finishes.
            guard UIApplication.shared.applicationState == .active else { activityState = nil; return }
            startedActivity = (try? Activity.request(attributes: AgentActivity(), content: content, pushType: nil)) != nil
        }
    }

    deinit {
        pending?.cancel()
        heartbeat?.cancel()
        for task in refreshes.values { task.cancel() }
    }

    func open(_ url: URL) -> Bool {
        guard let sessions, let active = sessions.active, url.scheme == "t3code-native" else { return false }
        if url == WidgetSnapshot.limitsURL {
            sessions.select(active.environment.id) { workspace in
                workspace.cancelOpening()
                workspace.skipRestoration()
                workspace.showUsage(across: sessions.machines, limits: true)
            }
            return true
        }
        guard url.host == "activity" else { return false }
        let token = url.lastPathComponent
        if let addresses = defaults.dictionary(forKey: Self.targetsKey) as? [String: [String]],
           let address = addresses[token], address.count == 2, sessions.machine(address[0]) != nil,
           enabled.contains(.agents) || enabled.contains(.live) {
            sessions.select(address[0]) { $0.openThread(ThreadDestination(id: address[1], fromWidget: true)) }
        } else {
            sessions.select(active.environment.id, combined: true) { workspace in
                workspace.cancelOpening()
                workspace.skipRestoration()
                workspace.showThreadList()
            }
        }
        return true
    }
}

private actor WidgetStore {
    let file: URL
    private var last: WidgetSnapshot?

    init(file: URL) { self.file = file }

    func publish(_ next: WidgetSnapshot) {
        guard !Task.isCancelled else { return }
        if next.agents == nil && next.usage == nil {
            last = nil
            guard FileManager.default.fileExists(atPath: file.path) else { return }
            try? FileManager.default.removeItem(at: file)
        } else {
            let fresh = last.map { next.date.timeIntervalSince($0.date) < 300 } ?? false
            guard !fresh || next.agents != last?.agents || next.usage != last?.usage else { return }
            do {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try JSONEncoder().encode(next).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                last = next
            } catch {
                try? FileManager.default.removeItem(at: file)
                last = nil
            }
        }
        WidgetCenter.shared.reloadTimelines(ofKind: WidgetSnapshot.agentKind)
        WidgetCenter.shared.reloadTimelines(ofKind: WidgetSnapshot.usageKind)
    }
}
