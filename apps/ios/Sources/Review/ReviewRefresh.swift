import Foundation

struct ReviewRefresh {
    private let scope: JSON
    private let reason: String?

    init?(signal: JSON, previous: inout JSON?) {
        guard let revision = signal.int ?? signal["revision"].int, signal != previous else { return nil }
        let last = previous?.int ?? previous?["revision"].int ?? 0
        guard revision > 0 || previous != nil else { return nil }
        // The server replays only its latest event. After a gap its scope cannot describe every change.
        let complete = revision > last && revision - last == 1 &&
            (previous == nil || previous?["streamId"] == signal["streamId"])
        previous = signal
        scope = complete ? signal["scope"] : .null
        reason = complete ? signal["reason"].string : nil
    }

    func matchesList(_ projects: Set<String>?) -> Bool {
        guard reason != "turn" else { return false }
        guard let projects else { return true }
        if let ids = scope["projectIds"].array { return !projects.isDisjoint(with: ids.compactMap(\.string)) }
        // Without complete membership, another checkout of this repository may be in the list.
        if scope["reference"] != .null { return true }
        return scope["projectId"].string.map(projects.contains) ?? true
    }

    func matches(_ target: JSON) -> Bool {
        func sameRepository(_ ref: JSON) -> Bool {
            guard let name = ref["repository"].string,
                  name.lowercased() == target["repository"].string?.lowercased() else { return false }
            guard let host = ref["host"].string, let other = target["host"].string else { return true }
            return host.lowercased() == other.lowercased()
        }
        let repositories = scope["repositories"].array ?? []
        let reference = scope["reference"]
        if reference != .null {
            return reference["number"] == target["number"] &&
                (sameRepository(reference) || repositories.contains(where: sameRepository))
        }
        if repositories.contains(where: sameRepository) { return true }
        if let ids = scope["projectIds"].array { return ids.contains(target["projectId"]) }
        return scope["projectId"] == .null || scope["projectId"] == target["projectId"]
    }
}

/// A visible review reads through its own machine. A notification never supplies a new destination.
@MainActor
final class ReviewUpdates {
    // A list and its details see the same host stream. Only a new read can skip
    // events seen by another screen. A cached page still needs them on Back.
    private final class Latest { var signal: JSON? }
    private let latest: Latest
    private var previous: JSON?
    private var events: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var queued: Task<Void, Never>?

    init(following source: ReviewUpdates? = nil) {
        latest = source?.latest ?? Latest()
    }

    deinit {
        events?.cancel()
        connection?.cancel()
        queued?.cancel()
    }

    func start(_ rpc: RPCClient, matches: @escaping (ReviewRefresh) -> Bool, refresh: @escaping () -> Void) {
        guard events == nil else { return }
        events = Task { [weak self] in
            do {
                let signals = try await rpc.stream("pullRequests.subscribeRefreshes", ["scoped": true])
                for try await signal in signals {
                    guard !Task.isCancelled, let self else { return }
                    guard let event = ReviewRefresh(signal: signal, previous: &previous) else { continue }
                    latest.signal = signal
                    if matches(event) { schedule(refresh) }
                }
            } catch {
                // Pull to refresh still works on hosts without this subscription.
            }
        }
        connection = Task { [weak self] in
            var first = true
            for await status in await rpc.statusUpdates(connect: false) {
                guard !Task.isCancelled, let self else { return }
                // A restarted host has no event to replay until its first change.
                if !first, status == .connected { schedule(refresh) }
                first = false
            }
        }
    }

    func stop() {
        events?.cancel()
        events = nil
        connection?.cancel()
        connection = nil
    }

    func willRead() {
        previous = latest.signal
        queued?.cancel()
        queued = nil
    }

    private func schedule(_ refresh: @escaping () -> Void) {
        // A routed write can invalidate both the reference and the host listing in one burst.
        guard queued == nil else { return }
        queued = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
            self?.queued = nil
            refresh()
        }
    }
}
