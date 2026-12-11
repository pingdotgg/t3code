import Foundation

protocol ReviewConnection: AnyObject, Sendable {
    var connection: (socketID: Int, environment: SavedEnvironment)? { get async }
    func call(_ method: String, _ payload: JSON, on socketID: Int) async throws -> JSON
}

/// Only the enabled workspace sockets in this scene may share a pull request.
/// Lists, linked threads and review guides belong to their original machine.
actor ReviewRouting {
    struct Operation {
        let method: String
        let write: Bool

        init?(_ method: String) {
            self.method = method
            switch method {
            case "pullRequests.summary", "pullRequests.stack", "pullRequests.detail", "pullRequests.preview",
                 "pullRequests.activity", "pullRequests.threadComments", "pullRequests.diffFileContents",
                 "pullRequests.filesViewed", "pullRequests.changeBreakdown", "pullRequests.reviewerCandidates",
                 "pullRequests.labelCandidates", "pullRequests.invalidate": write = false
            case "pullRequests.setFilesViewed", "pullRequests.runAction", "pullRequests.update", "pullRequests.comment",
                 "pullRequests.updateComment", "pullRequests.submitReview", "pullRequests.replyToThread",
                 "pullRequests.setReaction", "pullRequests.setThreadResolution", "pullRequests.requestReviewers",
                 "pullRequests.setLabels": write = true
            default: return nil
            }
        }
    }

    private struct Peer: Sendable {
        let rpc: any ReviewConnection
        let socket: Int
        let route: SavedEnvironment
        var local: Bool {
            !route.isCloud && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(route.baseURL.host()?.lowercased() ?? "")
        }

        func send(_ method: String, _ input: JSON, timeout: Int? = nil) async throws -> JSON {
            try Task.checkCancellation()
            guard let timeout else { return try await rpc.call(method, input, on: socket) }
            return try await withThrowingTaskGroup(of: JSON.self) { group in
                group.addTask { try await rpc.call(method, input, on: socket) }
                group.addTask {
                    try await Task.sleep(for: .seconds(timeout))
                    throw URLError(.timedOut)
                }
                defer { group.cancelAll() }
                guard let result = try await group.next() else { throw CancellationError() }
                return result
            }
        }
    }

    private struct Identity: Equatable {
        let host, provider, account: String

        init?(_ data: JSON) {
            guard let host = data["host"].string, !host.isEmpty,
                  let provider = data["provider"].string, !provider.isEmpty,
                  let account = data["accountId"].string, !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { return nil }
            self.host = host.lowercased()
            self.provider = provider
            self.account = account
        }
    }

    private struct Reader: Equatable {
        let origin, target: String
        let identity: Identity
        let reference: JSON

        func matches(_ input: JSON) -> Bool {
            input == .null ||
                (reference["projectId"] == input["projectId"] && reference["number"] == input["number"] &&
                 reference["repository"].string?.lowercased() == input["repository"].string?.lowercased() &&
                 (input["host"] == .null || reference["host"].string?.lowercased() == input["host"].string?.lowercased()))
        }
    }

    private let auth: EnvironmentAuth
    private let connections: @MainActor @Sendable () -> [any ReviewConnection]
    private var readers: [Reader] = []

    init(auth: EnvironmentAuth = .shared, connections: @escaping @MainActor @Sendable () -> [any ReviewConnection]) {
        self.auth = auth
        self.connections = connections
    }

    private func alternatives(to source: Peer, write: Bool) async -> [Peer] {
        guard let grants = try? await auth.reviewGrants(),
              grants[source.route.id]?.allows(source.route, write: write) == true else { return [] }
        let clients = await connections()
        guard clients.contains(where: { $0 === source.rpc }) else { return [] }
        var peers: [Peer] = []
        for client in clients where client !== source.rpc {
            guard let (socket, route) = await client.connection, route.id != source.route.id,
                  grants[route.id]?.allows(route, write: write) == true else { continue }
            peers.append(Peer(rpc: client, socket: socket, route: route))
        }
        return peers
    }

    private func allowed(_ source: Peer, _ peer: Peer, write: Bool) async -> Bool {
        guard !Task.isCancelled, await source.rpc.connection?.socketID == source.socket,
              await peer.rpc.connection?.socketID == peer.socket else { return false }
        let clients = await connections()
        guard clients.contains(where: { $0 === source.rpc }), clients.contains(where: { $0 === peer.rpc }),
              let grants = try? await auth.reviewGrants() else { return false }
        return grants[source.route.id]?.allows(source.route, write: write) == true &&
            grants[peer.route.id]?.allows(peer.route, write: write) == true
    }

    private func verified(_ peer: Peer, for origin: Peer, identity: Identity, write: Bool) async -> Bool {
        // Until both servers verify the same account, share the provider host alone.
        guard await allowed(origin, peer, write: write),
              let check = try? await peer.send("pullRequests.routingIdentity", ["host": .string(identity.host)], timeout: 2),
              Identity(check) == identity else { return false }
        return await allowed(origin, peer, write: write)
    }

    func call(_ op: Operation, _ input: JSON, from rpc: any ReviewConnection,
              on connection: (socketID: Int, environment: SavedEnvironment)) async throws -> JSON {
        let origin = Peer(rpc: rpc, socket: connection.socketID, route: connection.environment)
        if op.method == "pullRequests.invalidate" {
            let result = try await origin.send(op.method, input)
            await invalidate(origin, input, afterWrite: false)
            return result
        }
        guard let ref = Self.reference(input) else { return try await origin.send(op.method, input) }
        let viewed = op.method == "pullRequests.setFilesViewed"
        var invalidation: JSON = ["reference": ref]
        if viewed { invalidation["filesViewedOnly"] = true }
        do {
            let result = try await request(op, input, ref, origin)
            if op.write { await invalidate(origin, invalidation, afterWrite: true) }
            return result
        } catch {
            // A viewed-files batch may have updated some paths before failing.
            if viewed { await invalidate(origin, invalidation, afterWrite: true) }
            throw error
        }
    }

    private static func reference(_ input: JSON) -> JSON? {
        guard let project = input["projectId"].string, !project.isEmpty,
              let repository = input["repository"].string, !repository.isEmpty,
              let number = input["number"].int, number > 0 else { return nil }
        var ref: JSON = ["projectId": input["projectId"], "repository": input["repository"], "number": input["number"]]
        if let host = input["host"].string { ref["host"] = .string(host) }
        return ref
    }

    private func request(_ op: Operation, _ input: JSON, _ ref: JSON, _ origin: Peer) async throws -> JSON {
        let peers = await alternatives(to: origin, write: op.write)
        guard !peers.isEmpty else { return try await origin.send(op.method, input) }
        var payload = input
        var failure: Error?
        if !op.write {
            payload["allowStale"] = false
            if origin.local {
                do { return try await origin.send(op.method, payload, timeout: 30) }
                catch { try Task.checkCancellation(); failure = error }
            }
        }

        guard let project = try? await origin.send("pullRequests.routing", ref, timeout: 2),
              let identity = Identity(project),
              ref["host"] == .null || ref["host"].string?.lowercased() == identity.host,
              project["projectTitle"].string != nil, project["workspaceRoot"].string != nil,
              input["expectedAccountId"] == .null || input["expectedAccountId"] == project["accountId"] else {
            if let failure, !canUseStale(op, input) { throw failure }
            return try await origin.send(op.method, input)
        }
        payload["host"] = .string(identity.host)
        payload["expectedAccountId"] = .string(identity.account)
        var candidates = peers.filter(\.local)
        if op.write { candidates.insert(origin, at: origin.local ? 0 : candidates.count) }
        candidates += peers.filter { !$0.local }
        if !op.write && !origin.local { candidates.append(origin) }

        for peer in candidates {
            let alternate = peer.rpc !== origin.rpc
            if alternate {
                guard await verified(peer, for: origin, identity: identity, write: op.write) else { continue }
            }
            do {
                var result = try await peer.send(op.method, payload, timeout: op.write ? nil : 30)
                guard alternate else { return result }
                var resolved = ref
                resolved["host"] = .string(identity.host)
                let reader = Reader(origin: origin.route.id, target: peer.route.id, identity: identity, reference: resolved)
                readers.removeAll { $0 == reader }
                if readers.count == 256 { readers.removeFirst() }
                readers.append(reader)
                if let state = result["state"].string, ["open", "closed", "merged"].contains(state) {
                    var report: JSON = ["reference": resolved, "state": .string(state)]
                    if let draft = result["isDraft"].bool { report["isDraft"] = .bool(draft) }
                    Task { [report] in _ = try? await origin.send("pullRequests.reportState", report, timeout: 5) }
                }
                if result["projectId"].string != nil {
                    result["projectId"] = ref["projectId"]
                    if op.method == "pullRequests.detail" {
                        result["projectTitle"] = project["projectTitle"]
                        result["workspaceRoot"] = project["workspaceRoot"]
                    }
                }
                return result
            } catch {
                try Task.checkCancellation()
                // Only routeIdentity guarantees the server rejected a write before dispatch.
                let detail = (error as? RPCError)?.detail
                if op.write && !(detail?["_tag"] == "PullRequestOperationError" && detail?["operation"] == "routeIdentity") {
                    throw error
                }
                failure = error
            }
        }
        try Task.checkCancellation()
        if canUseStale(op, input) { return try await origin.send(op.method, input) }
        throw failure ?? RPCSubscription.changed
    }

    private func canUseStale(_ op: Operation, _ input: JSON) -> Bool {
        input["allowStale"] != false && (op.method == "pullRequests.summary" || op.method == "pullRequests.detail")
    }

    private func invalidate(_ origin: Peer, _ input: JSON, afterWrite: Bool) async {
        let ref = input["reference"]
        let used = readers.filter { $0.origin == origin.route.id && $0.matches(ref) }
        guard !used.isEmpty else { return }
        let peers = await alternatives(to: origin, write: false)
        await withTaskGroup(of: Void.self) { group in
            for peer in peers + (afterWrite ? [origin] : []) {
                let local = peer.rpc === origin.rpc
                let prior = used.last { $0.target == peer.route.id }
                guard local || prior != nil else { continue }
                group.addTask { [self] in
                    if let prior {
                        guard await verified(peer, for: origin, identity: prior.identity, write: false) else { return }
                    }
                    let viewed = input["filesViewedOnly"] == true
                    var payload: JSON = [:]
                    if ref != .null { payload["reference"] = prior?.reference ?? ref }
                    if viewed { payload["filesViewedOnly"] = true }
                    _ = try? await peer.send("pullRequests.invalidate", payload, timeout: 1)
                    if afterWrite && !viewed {
                        _ = try? await peer.send("pullRequests.invalidate", [:], timeout: 1)
                    }
                }
            }
        }
    }
}
