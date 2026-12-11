import Foundation

struct LinkedEnvironment: Decodable {
    let environmentId: String
    let label: String
    let endpoint: ConnectRelay.Endpoint?
    var linkedAt: String?
}

struct ConnectHostRequest: Decodable, Sendable, Equatable {
    struct Reported: Decodable, Sendable, Equatable {
        let hostName, platform, arch, version: String
    }

    struct Observed: Decodable, Sendable, Equatable {
        let city, country, asOrganization: String?
    }

    let requestId, status, environmentId, environmentPublicKey, hostKeyThumbprint: String
    let reported: Reported
    let observed: Observed?
    let managedTunnelsEnabled: Bool
    let createdAt, expiresAt: String

    var isLive: Bool {
        guard status == "pending" || status == "approved",
              requestId.wholeMatch(of: /^hr_[A-Za-z0-9_-]{16,64}$/) != nil,
              let end = try? Date(expiresAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: expiresAt.contains(".")))
        else { return false }
        return end > .now
    }
}

enum ConnectError: LocalizedError {
    case signedOut, badResponse, offline, unavailable, incompleteSignIn
    case requestFailed(Int)

    var errorDescription: String? {
        switch self {
        case .signedOut: String(localized: "Sign in to T3 Connect again.")
        case .badResponse: String(localized: "T3 Connect returned an unexpected response.")
        case .offline: String(localized: "This server is offline. Start T3 Code on the host and try again.")
        case .unavailable: String(localized: "This server is no longer available to your account. Refresh the list and try again.")
        case .incompleteSignIn: String(localized: "Use the full sign-in page to finish signing in.")
        case .requestFailed(let status): String(localized: "T3 Connect could not complete the request (HTTP \(status)).")
        }
    }
}

struct ConnectRelay {
    struct Endpoint: Decodable {
        let httpBaseUrl: URL
    }

    struct Grant: Decodable {
        let environmentId: String
        let endpoint: Endpoint
        let credential: String
        let expiresAt: String

        func validate(for id: String) throws {
            let url = endpoint.httpBaseUrl
            guard environmentId == id, !credential.isEmpty,
                  url.scheme?.lowercased() == "https", url.host?.isEmpty == false,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil
            else { throw ConnectError.badResponse }
        }

        func canRetry(at now: Date) -> Bool {
            let style = Date.ISO8601FormatStyle(includingFractionalSeconds: expiresAt.contains("."))
            let expiration = try? Date(expiresAt, strategy: style)
            return (expiration?.timeIntervalSince(now) ?? 0) > 3
        }
    }

    private struct Listing: Decodable {
        let environments: [LinkedEnvironment]
    }

    private struct Token: Decodable {
        let access_token: String
        let token_type: String
        let scope: String
    }

    let origin: URL
    private let scope = "environment:connect"
    let session: URLSession

    init(origin: URL = URL(string: "https://relay.t3.codes")!, session: URLSession = URLSession(configuration: .ephemeral)) {
        self.origin = origin
        self.session = session
    }

    private func authorized(_ url: URL, token: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    func list(token: String) async throws -> [LinkedEnvironment] {
        let result: Listing = try await send(authorized(origin.appending(path: "v1/environments"), token: token))
        return result.environments.sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
    }

    func hostRequests(token: String) async throws -> [ConnectHostRequest] {
        struct Listing: Decodable { let requests: [ConnectHostRequest] }
        let result: Listing = try await send(authorized(origin.appending(path: "v1/client/host-requests"), token: token))
        return result.requests.filter(\.isLive)
    }

    enum Decision: String { case approve, reject }

    func decide(_ host: ConnectHostRequest, _ decision: Decision, token: String) async throws -> ConnectHostRequest {
        guard host.isLive else { throw ConnectError.unavailable }
        let url = origin.appending(path: "v1/client/host-requests").appending(component: host.requestId)
            .appending(component: decision.rawValue)
        var request = authorized(url, token: token)
        request.httpMethod = "POST"
        if decision == .approve {
            guard host.status == "pending", host.verificationCode != nil else { throw ConnectError.badResponse }
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(["hostKeyThumbprint": host.hostKeyThumbprint])
        }
        let result: ConnectHostRequest = try await send(request)
        guard result.requestId == host.requestId, result.environmentId == host.environmentId,
              result.hostKeyThumbprint == host.hostKeyThumbprint,
              result.status == (decision == .approve ? "approved" : "rejected") else { throw ConnectError.badResponse }
        return result
    }

    func deregister(_ machine: LinkedEnvironment, token: String) async throws {
        struct Receipt: Decodable { let ok: Bool }
        // A machine can register again with the same ID while the confirmation is open.
        let id = machine.environmentId
        guard !id.isEmpty, ![".", ".."].contains(id), !id.contains("/"), let linked = machine.linkedAt, !linked.isEmpty,
              try await list(token: token).contains(where: { $0.environmentId == id && $0.linkedAt == linked }) else {
            throw ConnectError.unavailable
        }
        try Task.checkCancellation()
        let url = origin.appending(path: "v1/client/environment-links").appending(component: id)
        var request = authorized(url, token: token)
        request.httpMethod = "DELETE"
        let result: Receipt = try await send(request)
        guard result.ok else { throw ConnectError.badResponse }
    }

    func grant(
        environmentID: String,
        token: String,
        thumbprint: String,
        proof: (URL, String?) async throws -> String
    ) async throws -> Grant {
        let exchangeURL = origin.appending(path: "v1/client/dpop-token")
        var exchange = URLRequest(url: exchangeURL)
        exchange.httpMethod = "POST"
        exchange.setValue(try await proof(exchangeURL, nil), forHTTPHeaderField: "DPoP")
        exchange.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var form = URLComponents()
        form.queryItems = [
            .init(name: "grant_type", value: "urn:ietf:params:oauth:grant-type:token-exchange"),
            .init(name: "subject_token", value: token),
            .init(name: "subject_token_type", value: "urn:ietf:params:oauth:token-type:jwt"),
            .init(name: "requested_token_type", value: "urn:ietf:params:oauth:token-type:access_token"),
            .init(name: "resource", value: origin.absoluteString),
            .init(name: "client_id", value: "t3-mobile"),
            .init(name: "scope", value: scope)
        ]
        exchange.httpBody = form.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B").data(using: .utf8)
        let relay: Token = try await send(exchange)
        guard relay.token_type == "DPoP", relay.scope == scope, !relay.access_token.isEmpty else {
            throw ConnectError.badResponse
        }

        let url = origin.appending(path: "v1/environments").appending(component: environmentID).appending(path: "connect")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("DPoP \(relay.access_token)", forHTTPHeaderField: "Authorization")
        request.setValue(try await proof(url, relay.access_token), forHTTPHeaderField: "DPoP")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["clientProofKeyThumbprint": thumbprint])
        let result: Grant = try await send(request)
        try result.validate(for: environmentID)
        return result
    }

    private func send<Response: Decodable>(_ request: URLRequest) async throws -> Response {
        let (data, response) = try await session.data(for: request, delegate: RejectRedirects())
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw ConnectError.badResponse }
        switch status {
        case 200..<300:
            do { return try JSONDecoder().decode(Response.self, from: data) }
            catch { throw ConnectError.badResponse }
        case 401: throw ConnectError.signedOut
        case 403, 404: throw ConnectError.unavailable
        case 502...504: throw ConnectError.offline
        default: throw ConnectError.requestFailed(status)
        }
    }

    // Keep this in step with connectDeviceVerificationCode in packages/contracts/src/auth.ts.
    static func verificationCode(_ thumbprint: String) -> String {
        let source = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        let alphabet = Array("23456789ABCDEFGHJKLMNPQRSTUVWXYZ")
        let code = thumbprint.prefix(8).map { alphabet[(source.firstIndex(of: $0) ?? 0) % alphabet.count] }
        return String(code.prefix(4)) + "-" + String(code.dropFirst(4))
    }
}

@MainActor
final class ConnectApprovals {
    private var pending: [String: (session: String, grant: ConnectRelay.Grant)] = [:]

    func forget(_ id: String) { pending[id] = nil }

    // A pending approval leaves the one-time grant unspent. Only this response
    // lets us safely submit the same grant when the user taps Continue.
    func connect(
        environmentID: String,
        session: String,
        now: Date = .now,
        mint: () async throws -> ConnectRelay.Grant,
        redeem: (ConnectRelay.Grant) async throws -> SavedEnvironment
    ) async throws -> SavedEnvironment {
        let grant: ConnectRelay.Grant
        if let waiting = pending.removeValue(forKey: environmentID),
           waiting.session == session, waiting.grant.canRetry(at: now) {
            grant = waiting.grant
        } else {
            grant = try await mint()
        }
        try Task.checkCancellation()
        do {
            return try await redeem(grant)
        } catch EnvironmentAuthError.approvalPending {
            try Task.checkCancellation()
            pending[environmentID] = (session, grant)
            throw EnvironmentAuthError.approvalPending
        }
    }
}
