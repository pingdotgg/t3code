import Foundation

struct LinkedMachineAccess {
    private static let expiryWarning: TimeInterval = 5 * 86_400

    enum Target: Equatable {
        case link(String)
        case session(String)
    }

    let target: Target
    let value: JSON

    var id: String {
        switch target { case .link(let id), .session(let id): id }
    }

    var outgoing: Bool {
        if case .link = target { return true }
        return false
    }

    init?(link: JSON, from host: String) {
        if let grant = link.object?["grantId"] {
            guard let id = grant.string, !id.isEmpty else { return nil }
        }
        guard let id = link["environmentId"].string, !id.isEmpty, id != host,
              link["linkedAt"].workspaceDate != nil, link["expiresAt"].workspaceDate != nil,
              link["access"].string.flatMap(PeerLinkAccess.init) != nil else { return nil }
        target = .link(id)
        value = link
    }

    // Auth lists MCP sessions, without the signed peer flag or the runtime mode.
    // A client-supplied “T3 Code · …” name cannot establish either one.
    init?(session: JSON) {
        guard session["subject"] == "mcp-client", session["method"] == "bearer-access-token",
              session["client"]["deviceType"] == "bot", session["current"] == false,
              let id = session["sessionId"].string, !id.isEmpty else { return nil }
        target = .session(id)
        value = session
    }

    var name: String {
        switch target {
        case .link(let id):
            let label = Self.label(value["label"].string ?? "")
            return label.isEmpty ? Self.label(id) : label
        case .session: return Self.label(value["client"]["label"].string ?? String(localized: "Agent"))
        }
    }

    static func label(_ text: String) -> String {
        visibleApprovalText(text).split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    var access: String {
        if case .link = target, let level = value["access"].string.flatMap(PeerLinkAccess.init) { return level.title }
        let grants = Set((value["permissions"].array ?? value["scopes"].array ?? []).compactMap(\.string))
        if grants == ["orchestration:read"] { return PeerLinkAccess.read.title }
        if grants == ["orchestration:read", "orchestration:operate"] { return String(localized: "Read and run threads") }
        if grants == ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"] {
            return PeerLinkAccess.full.title
        }
        return grants.isEmpty ? String(localized: "None") : Self.label(grants.sorted().joined(separator: " · "))
    }

    var address: String? {
        switch target {
        case .link:
            let origins = (value["urls"].array ?? []).compactMap { entry -> String? in
                guard let text = entry.string, let url = URL(string: text) else { return nil }
                return try? PairingLink.origin(url).absoluteString
            }
            return origins.isEmpty ? nil : origins.joined(separator: "\n")
        case .session: return value["client"]["ipAddress"].string.map(Self.label)
        }
    }

    var expiry: String? {
        value["expiresAt"].workspaceDate.map { date in
            let time = date.formatted(date: .abbreviated, time: .shortened)
            return String(localized: "Expires \(time)")
        }
    }

    func status(at now: Date = Date()) -> String? {
        guard let end = value["expiresAt"].workspaceDate else { return nil }
        if value["status"] == "expired" || end <= now { return String(localized: "Expired") }
        if case .session = target { return expiry }
        guard value["status"] == "reachable" else { return String(localized: "Unreachable") }
        if value["lastError"].string != nil { return String(localized: "Last request failed") }
        return end.timeIntervalSince(now) <= Self.expiryWarning ? expiry : String(localized: "Reachable")
    }

    func nextChange(after now: Date) -> Date? {
        guard let end = value["expiresAt"].workspaceDate, end > now, value["status"] != "expired" else { return nil }
        let warning = end.addingTimeInterval(-Self.expiryWarning)
        return outgoing && warning > now ? warning : end
    }

    func matches(_ other: Self) -> Bool {
        guard target == other.target else { return false }
        switch target {
        case .link:
            return ["grantId", "linkedAt", "access", "urls", "label"].allSatisfy { value[$0] == other.value[$0] }
        case .session:
            return ["issuedAt", "client", "permissions", "scopes"].allSatisfy { value[$0] == other.value[$0] }
        }
    }

    static func list(on rpc: RPCClient, host: String, source: RPCSubscription) async throws -> [Self] {
        let result = try await rpc.call("peerLinks.list", whileActive: source)
        guard let entries = result["links"].array else { throw EnvironmentAuthError.invalidResponse }
        return try entries.map {
            guard let link = Self(link: $0, from: host) else { throw EnvironmentAuthError.invalidResponse }
            return link
        }
    }

    enum Outcome { case removed, unconfirmedPeer, changed }

    func revoke(on rpc: RPCClient, host: String, source: RPCSubscription) async throws -> Outcome {
        switch target {
        case .link(let id):
            var input: JSON = ["environmentId": .string(id)]
            if let grant = value["grantId"].string {
                input["expectedGrantId"] = .string(grant)
            } else {
                // Only hosts that listed the grant without an ID need a best-effort recheck.
                let current = try await Self.list(on: rpc, host: host, source: source)
                guard current.contains(where: matches) else { return .changed }
            }
            let reply = try await rpc.call("peerLinks.unlink", input, whileActive: source)
            guard let removed = reply["removed"].bool else { throw EnvironmentAuthError.invalidResponse }
            guard removed else { return .changed }
            return reply["endedThere"] == true ? .removed : .unconfirmedPeer
        case .session(let id):
            guard await rpc.connectedSocketID == source.socketID else { throw RPCSubscription.changed }
            let body: JSON = ["sessionId": .string(id)]
            let data = try await EnvironmentAuth.shared.data(for: host, path: "/api/auth/clients/revoke",
                method: "POST", body: JSONEncoder().encode(body))
            guard let revoked = try JSON(data: data)["revoked"].bool else { throw EnvironmentAuthError.invalidResponse }
            return revoked ? .removed : .changed
        }
    }
}
