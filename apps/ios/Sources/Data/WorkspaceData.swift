import Foundation

// Reduce every server event in order off the main actor. UIKit only needs the newest completed
// projection, including when the main thread is busy tracking a gesture or resizing the window.
actor WorkspaceData {
    typealias SnapshotPreparation = @Sendable ([TimelineItem]) -> Void
    private let rpc: RPCClient
    private let environmentID: String
    private let cacheOwner: WorkspaceCache.Owner
    private var previewCatalog: ProviderCatalog?
    private var shellState: ShellProjection?
    private var previewRead: Task<ShellSnapshot?, Never>?
    private let shellFeed = Feed<ShellSnapshot>()
    private var threads: [String: ThreadProjection] = [:]
    private var feeds: [String: Feed<ThreadDetail>] = [:]
    private var recent: [String] = []
    private struct HistoryLoad: Hashable {
        let snapshot: UUID
        let workAnchor: String?
    }
    private var loadingHistory: Set<HistoryLoad> = []
    private var archiveRequested = false
    private var archiveRefresh: Task<Void, Error>?

    init(rpc: RPCClient, environmentID: String) {
        self.rpc = rpc
        self.environmentID = environmentID
        cacheOwner = WorkspaceCache.Owner(environmentID)
    }

    static func purgeCache(environmentID: String) async throws {
        try await WorkspaceCache.shared.purge(environmentID)
    }

    func updatePreviewCatalog(_ catalog: ProviderCatalog) {
        previewCatalog = catalog
        // The first thread snapshot can arrive before its model name.
        for id in feeds.keys {
            if let detail = threads[id]?.detail { savePreview(detail) }
        }
    }

    private func savePreview(_ detail: ThreadDetail) {
        Task { await WorkspaceCache.shared.save(.thread(detail, catalog: previewCatalog), owner: cacheOwner) }
    }

    func flushCache() async {
        if let shellState { await WorkspaceCache.shared.save(.shell(shellState.snapshot), owner: cacheOwner) }
        for id in feeds.keys {
            if let detail = threads[id]?.detail {
                await WorkspaceCache.shared.save(.thread(detail, catalog: previewCatalog), owner: cacheOwner)
            }
        }
        await WorkspaceCache.shared.flushPending(cacheOwner)
    }

    func releaseRecentThreads() async {
        for id in recent { threads[id] = nil }
        recent.removeAll()
        // Pending writes can hold the last published transcript until the next cache flush.
        await WorkspaceCache.shared.flushPending(cacheOwner)
    }

    // Concurrent readers on the same machine share the same disk read.
    func shellPreview() async -> ShellSnapshot? {
        guard shellState == nil else { return nil }
        if let previewRead { return await previewRead.value }
        let read = Task { [cacheOwner] in await WorkspaceCache.shared.shell(cacheOwner) }
        previewRead = read
        defer { previewRead = nil }
        return await read.value
    }

    func shell(includePreview: Bool = true) -> AsyncThrowingStream<ShellSnapshot, Error> {
        let token = UUID()
        let stream = shellFeed.observe(token, initial: shellState?.snapshot) { [weak self] in
            Task { await self?.stopShell(token) }
        }
        if includePreview, shellState == nil {
            Task {
                guard let saved = await shellPreview(), shellState == nil else { return }
                shellFeed.observers[token]?.yield(saved)
            }
        }
        if shellFeed.worker == nil {
            shellFeed.worker = Task { await followShell() }
        }
        return stream
    }

    private func stopShell(_ token: UUID) {
        shellFeed.remove(token)
        if shellFeed.worker == nil {
            archiveRefresh?.cancel()
            archiveRefresh = nil
        }
    }

    private func followShell() async {
        do {
            var input: JSON = ["omitIdleSubagents": true, "omitOlderSettled": true, "requestCompletionMarker": true]
            if let shellState { input["afterSequence"] = .number(Double(shellState.sequence)) }
            let updates = try await rpc.stream("orchestration.subscribeShell", input) { ($0, $1.socketID) }
            for try await (update, socketID) in updates {
                try Task.checkCancellation()
                // A replacement socket can answer a ping before replaying project removals.
                // Queued updates from the previous socket can still be in this stream.
                if update["kind"] == "synchronized", let state = shellState {
                    guard state.synchronizedSocketID != socketID else { continue }
                    state.synchronizedSocketID = socketID
                    publishShell(state)
                    continue
                }
                let snapshot = update["kind"] == "snapshot" && update["resolvedRepositoryIdentityRoots"] == .null
                if snapshot {
                    let state = try ShellProjection(snapshot: update["snapshot"])
                    state.synchronizedSocketID = socketID
                    shellState = state
                    publishShell(state)
                } else {
                    guard shellState?.apply(update) == true else { continue }
                    scheduleShell()
                }
                if update["kind"] == "thread.removed", let id = update["threadId"].string {
                    if feeds[id] == nil {
                        recent.removeAll { $0 == id }
                        threads[id] = nil
                    }
                    Task { await WorkspaceCache.shared.removeThread(id, owner: cacheOwner) }
                }
                if archiveRequested && (snapshot || update["kind"] == "thread.removed") {
                    archiveRefresh?.cancel()
                    archiveRefresh = fetchArchive()
                }
            }
            if !Task.isCancelled { shellFeed.finish() }
        } catch {
            if !Task.isCancelled { shellFeed.finish(error) }
        }
    }

    private func scheduleShell() {
        guard shellFeed.flush == nil else { return }
        shellFeed.flush = Task {
            do { try await Task.sleep(for: .milliseconds(60)) } catch { return }
            guard !Task.isCancelled, let shellState else { return }
            publishShell(shellState)
        }
    }

    private func publishShell(_ state: ShellProjection) {
        let value = state.snapshot
        shellFeed.publish(value)
        Task { await WorkspaceCache.shared.save(.shell(value), owner: cacheOwner) }
        for (id, feed) in feeds {
            if let thread = threads[id], thread.updateShell(state.threads[id]) { publishThread(thread, to: feed) }
        }
    }

    func loadArchive() async throws {
        archiveRequested = true
        if archiveRefresh == nil { archiveRefresh = fetchArchive() }
        try await archiveRefresh?.value
    }

    // The combined list, single-machine list and reconnect can request the same page.
    private func fetchArchive() -> Task<Void, Error> {
        Task { [shellState] in
            defer { if !Task.isCancelled { archiveRefresh = nil } }
            guard let state = shellState else { return }
            let result = try await rpc.call("orchestration.getArchivedShellSnapshot")
            try Task.checkCancellation()
            guard state === self.shellState else { return }
            try state.addPage(result, archive: true)
            publishShell(state)
        }
    }

    func loadOlderSettled() async throws {
        guard let state = shellState, let before = state.olderBefore else { return }
        let result = try await rpc.call("orchestration.getOlderSettledThreads", [
            "before": before, "limit": .number(Double(ShellProjection.pageSize))
        ])
        try Task.checkCancellation()
        guard state === shellState, state.olderBefore == before else { return }
        try state.addPage(result, archive: false)
        publishShell(state)
    }

    func search(_ query: String, projectIDs: Set<String>? = nil, environmentLabel: String? = nil,
                olderTitlesOn socket: Int? = nil) async throws -> [ThreadSummary] {
        guard let state = shellState,
              var input = ThreadSearchQuery(query).input(before: state.searchBefore, projectIDs: projectIDs,
                                                        environmentLabel: environmentLabel) else { return [] }
        let result: JSON
        if let socket {
            guard state.olderBefore != nil, state.synchronizedSocketID == socket else { return [] }
            input["titlesOnly"] = true
            result = try await rpc.call("orchestration.searchThreads", input, on: socket)
        } else {
            result = try await rpc.call("orchestration.searchThreads", input)
        }
        try Task.checkCancellation()
        guard state === shellState else { return [] }
        return state.matches(result)
    }

    func lookupThread(_ id: String) async throws -> ThreadSummary {
        try await versionedThread(id).thread
    }

    func versionedThread(_ id: String) async throws -> (thread: ThreadSummary, sequence: Int) {
        if let row = shellState?.versionedThread(id) { return row }
        if feeds[id] != nil, let state = threads[id] { return (state.detail.thread, state.sequence) }
        // Family queries exclude archived threads. This bounded read also seeds the subscription
        // cursor, so opening a deep link does not download the same transcript twice.
        let path = try Self.threadPath(id) + "/bounded?compactTurnItems=1&dedupeBodies=1&compactIds=1&deferWork=1&pruneOffWindowMessages=1"
        let bytes: Data
        do {
            bytes = try await EnvironmentAuth.shared.data(for: environmentID, path: path)
        } catch EnvironmentAuthError.http(404) {
            throw WorkspaceReadError.deletedThread
        }
        try Task.checkCancellation()
        let state = try ThreadProjection(snapshot: JSON(data: bytes))
        guard state.detail.thread.id == id else { throw WorkspaceReadError.invalidSnapshot }
        guard state.detail.thread.raw["deletedAt"] == .null else { throw WorkspaceReadError.deletedThread }
        if let row = shellState?.versionedThread(id) { return row }
        if let current = threads[id], current.sequence >= state.sequence { return (current.detail.thread, current.sequence) }
        if feeds[id] == nil {
            threads[id] = state
            recent.removeAll { $0 == id }
            retire(id)
        }
        return (state.detail.thread, state.sequence)
    }

    func liveThread(_ id: String, on subscription: RPCSubscription) -> ThreadDetail? {
        guard let detail = threads[id]?.detail, detail.subscription == subscription else { return nil }
        return detail
    }

    func savedPreview(_ id: String) async -> ThreadDetail? {
        guard threads[id] == nil, shellState?.versionedThread(id)?.thread.isRunning == false else { return nil }
        return await WorkspaceCache.shared.thread(id, owner: cacheOwner)
    }

    func thread(_ id: String, includePreview: Bool = true,
                prepare: SnapshotPreparation? = nil) -> AsyncThrowingStream<ThreadDetail, Error> {
        recent.removeAll { $0 == id }
        let feed = feeds[id] ?? Feed<ThreadDetail>()
        feeds[id] = feed
        _ = threads[id]?.updateShell(shellState?.threads[id])
        let token = UUID()
        let stream = feed.observe(token, initial: threads[id]?.detail) { [weak self] in
            Task { await self?.stopThread(id, token: token) }
        }
        if let detail = threads[id]?.detail {
            savePreview(detail)
        } else if includePreview {
            Task {
                guard let saved = await WorkspaceCache.shared.thread(id, owner: cacheOwner), threads[id] == nil else { return }
                feed.observers[token]?.yield(saved)
            }
        }
        if feed.worker == nil {
            let first = threads[id] == nil ? prepare : nil
            feed.worker = Task { await followThread(id, feed: feed, prepare: first) }
        }
        return stream
    }

    private func stopThread(_ id: String, token: UUID) {
        guard let feed = feeds[id], feed.observers[token] != nil else { return }
        feed.remove(token)
        if feed.worker == nil { retire(id) }
    }

    private func retire(_ id: String) {
        feeds[id] = nil
        guard let state = threads[id] else { return }
        state.endSubscription()
        if state.detail.items.count > 2_000 {
            threads[id] = nil
            return
        }
        recent.append(id)
        while recent.count > 4 { threads[recent.removeFirst()] = nil }
    }

    private func followThread(_ id: String, feed: Feed<ThreadDetail>,
                              prepare: SnapshotPreparation?) async {
        var prepare = prepare
        func subscribe(deltas: Bool) async throws {
            var input: JSON = [
                "threadId": .string(id), "acceptBoundedSnapshot": true,
                "acceptCompactTurnItems": true, "acceptDedupedBodies": true,
                "acceptCompactIds": true, "acceptDeferredWork": true,
                "acceptPrunedOffWindowMessages": true, "requestCompletionMarker": true
            ]
            if deltas { input["acceptTextDeltas"] = true }
            if let sequence = threads[id]?.resumeSequence { input["afterSequence"] = .number(Double(sequence)) }
            let updates = try await rpc.stream("orchestration.subscribeThread", input) { ($0, $1) }
            for try await (update, subscription) in updates {
                try Task.checkCancellation()
                if update["kind"] == "snapshot" {
                    let state = try ThreadProjection(snapshot: update, subscription: subscription)
                    guard state.detail.thread.id == id else { throw WorkspaceReadError.invalidSnapshot }
                    _ = state.updateShell(shellState?.threads[id])
                    threads[id] = state
                    // Let the selected chat start layout before the main actor drains the stream.
                    prepare?(state.detail.items)
                    prepare = nil
                    publishThread(state, to: feed)
                } else if let state = threads[id], try state.apply(update, from: subscription) {
                    if update["kind"] == "synchronized" {
                        publishThread(state, to: feed)
                        continue
                    }
                    guard feed.flush == nil else { continue }
                    feed.flush = Task {
                        do { try await Task.sleep(for: .milliseconds(32)) } catch { return }
                        guard !Task.isCancelled, feeds[id] === feed, threads[id] === state else { return }
                        publishThread(state, to: feed)
                    }
                } else if update["kind"] == "text-delta", threads[id] == nil {
                    throw ThreadProjection.DeltaMismatch()
                }
            }
        }
        var failure: Error?
        do {
            do {
                try await subscribe(deltas: true)
            } catch is ThreadProjection.DeltaMismatch {
                guard !Task.isCancelled, feeds[id] === feed else { return }
                // The RPC queue may have advanced beyond the bad chunk. Drop
                // its cursor and require a new snapshot before enabling sends.
                if let stale = threads.removeValue(forKey: id) {
                    stale.endSubscription()
                    feed.publish(stale.detail)
                }
                try await subscribe(deltas: false)
            }
        } catch {
            failure = error
        }
        guard !Task.isCancelled, feeds[id] === feed else { return }
        if let state = threads[id] {
            state.endSubscription()
            feed.publish(state.detail)
        }
        if failure as? WorkspaceReadError == .deletedThread {
            Task { await WorkspaceCache.shared.removeThread(id, owner: cacheOwner) }
        }
        if failure != nil { threads[id] = nil }
        feed.finish(failure)
        retire(id)
    }

    private func publishThread(_ state: ThreadProjection, to feed: Feed<ThreadDetail>) {
        let value = state.detail
        feed.publish(value)
        savePreview(value)
    }

    private func itemAddress(threadID: String, itemID: String) -> JSON {
        let source = threads[threadID]?.sourceThreadID(of: itemID) ?? threadID
        return ["threadId": .string(source), "itemId": .string(itemID)]
    }

    func commandOutput(threadID: String, itemID: String) async throws -> AsyncThrowingStream<JSON, Error> {
        try await rpc.stream("orchestration.subscribeCommandOutput", itemAddress(threadID: threadID, itemID: itemID))
    }

    func item(threadID: String, itemID: String) async throws -> JSON {
        let result = try await rpc.call("orchestration.getTurnItem", itemAddress(threadID: threadID, itemID: itemID))
        guard result["item"]["id"].string == itemID else { throw WorkspaceReadError.missingItem }
        return result["item"]
    }

    private static let unreserved = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

    private static func threadPath(_ id: String) throws -> String {
        guard !id.isEmpty, id != ".", id != "..",
              let thread = id.addingPercentEncoding(withAllowedCharacters: Self.unreserved) else {
            throw WorkspaceReadError.invalidSnapshot
        }
        return "/api/orchestration/threads/" + thread
    }

    static func historyPath(_ id: String, cursor: String, throughEntryID: String?, workAnchor: String?) throws -> String {
        func encode(_ value: String) throws -> String {
            guard !value.isEmpty, let encoded = value.addingPercentEncoding(withAllowedCharacters: unreserved)
            else { throw WorkspaceReadError.invalidPage }
            return encoded
        }
        let path = try threadPath(id) + "/history?compactIds=1&cursor=" + encode(cursor)
        if let workAnchor { return try path + "&view=work&throughEntryId=" + encode(workAnchor) }
        let history = path + "&deferWork=1"
        if let throughEntryID { return try history + "&detach=1&throughEntryId=" + encode(throughEntryID) }
        return history
    }

    func loadOlder(_ id: String, throughEntryID: String? = nil, gapBefore: String? = nil,
                   workAnchor: String? = nil) async throws {
        guard let state = threads[id] else { return }
        let load = HistoryLoad(snapshot: state.detail.timelineSnapshot, workAnchor: workAnchor)
        guard loadingHistory.insert(load).inserted else { return }
        var pages = Set<String>()
        var itemCount = 0
        var byteCount = 0
        defer {
            loadingHistory.remove(load)
            if byteCount > 0, threads[id] === state, let feed = feeds[id] { publishThread(state, to: feed) }
        }
        let target = throughEntryID == "" ? nil : throughEntryID
        var next = state.historyCursor(throughEntryID: target, gapBefore: gapBefore, workAnchor: workAnchor)
        // Use the shared client's per-action limits, including for servers that cannot detach a fork.
        while let cursor = next, pages.count < 16, itemCount < 4_000, byteCount < 8 * 1_048_576 {
            try Task.checkCancellation()
            guard pages.insert(cursor).inserted else { throw WorkspaceReadError.invalidPage }
            let path = try Self.historyPath(id, cursor: cursor, throughEntryID: target, workAnchor: workAnchor)
            let bytes = try await EnvironmentAuth.shared.data(for: environmentID, path: path)
            try Task.checkCancellation()
            guard threads[id] === state else { return }
            let page = try JSON(data: bytes)
            next = try state.prepend(page, requestedCursor: cursor, throughEntryID: target, workAnchor: workAnchor)
            itemCount += page["items"].array?.count ?? 0
            byteCount += bytes.count
        }
    }
}

private final class Feed<Value: Sendable> {
    typealias Stream = AsyncThrowingStream<Value, Error>
    var observers: [UUID: Stream.Continuation] = [:]
    var worker: Task<Void, Never>?
    var flush: Task<Void, Never>?

    func observe(_ token: UUID, initial: Value?, onStop: @escaping @Sendable () -> Void) -> Stream {
        let (stream, observer) = Stream.makeStream(bufferingPolicy: .bufferingNewest(1))
        observers[token] = observer
        observer.onTermination = { _ in onStop() }
        if let initial { observer.yield(initial) }
        return stream
    }

    func publish(_ value: Value) {
        flush?.cancel()
        flush = nil
        for observer in observers.values { observer.yield(value) }
    }

    func remove(_ token: UUID) {
        observers[token] = nil
        if observers.isEmpty { finish() }
    }

    func finish(_ error: Error? = nil) {
        worker?.cancel()
        worker = nil
        flush?.cancel()
        flush = nil
        for observer in observers.values { observer.finish(throwing: error) }
        observers.removeAll()
    }
}
