import ClerkKit
import Foundation

struct ConnectSession: Equatable, Sendable {
    let id: String
    let account: Data
}

@MainActor
final class ConnectClient {
    static let shared = ConnectClient()

    // These are the public T3 identifiers from .env.example and the mobile callback
    // in docs/operations/02_connect-setup.md. ASWebAuthenticationSession owns the callback.
    private lazy var clerk = Clerk.configure(
        publishableKey: "pk_live_Y2xlcmsudDMuY29kZXMk",
        options: .init(
            telemetryEnabled: false,
            redirectConfig: .init(redirectUrl: "clerk://com.t3tools.t3code.dev.callback", callbackUrlScheme: "clerk")
        )
    )
    private let relay = ConnectRelay()
    private let auth = EnvironmentAuth.shared
    private var approvals = ConnectApprovals()
    private var listing: (session: ConnectSession, machines: [LinkedEnvironment])?
    var listedMachines: [LinkedEnvironment] {
        guard let listing, session == listing.session else { return [] }
        return listing.machines
    }
    private var chooseAccount: Bool {
        get { UserDefaults.standard.bool(forKey: "connect-choose-account") }
        set { UserDefaults.standard.set(newValue, forKey: "connect-choose-account") }
    }

    private init() {}

    var email: String? { clerk.user?.primaryEmailAddress?.emailAddress }
    var session: ConnectSession? {
        guard let session = clerk.session, session.status == .active, let id = clerk.user?.id else { return nil }
        return ConnectSession(id: session.id, account: Data(id.utf8))
    }
    var hasSession: Bool { session != nil }
    var supportsEmailCode: Bool {
        clerk.environment?.userSettings.attributes["email_address"]?.firstFactors?.contains("email_code") == true
    }

    func sendCode(to email: String) async throws {
        try await clerk.auth.signInWithEmailCode(emailAddress: email)
    }

    func verifyCode(_ code: String) async throws {
        guard let attempt = clerk.auth.currentSignIn else { throw ConnectError.signedOut }
        try await attempt.verifyCode(code)
        guard hasSession else { throw ConnectError.incompleteSignIn }
    }

    func isSignedIn() async throws -> Bool {
        try await clerk.refreshClient()
        try await finishSignOut()
        return hasSession
    }

    func signIn(provider: String? = nil) async throws {
        if let provider {
            _ = try await clerk.auth.signInWithOAuth(provider: OAuthProvider(strategy: provider),
                                                    prefersEphemeralWebBrowserSession: chooseAccount)
        } else {
            try await clerk.auth.startHostedAuth(prefersEphemeralWebBrowserSession: chooseAccount)
        }
        guard hasSession else { throw ConnectError.incompleteSignIn }
    }

    func socialProviders() async -> [(name: String, strategy: String)] {
        if clerk.environment == nil { _ = try? await clerk.refreshEnvironment() }
        return clerk.environment?.userSettings.social.values
            .filter { $0.enabled && $0.authenticatable }
            .map { (name: $0.name, strategy: $0.strategy) }
            .sorted { $0.name < $1.name } ?? []
    }

    func signOut(_ current: ConnectSession, detach: @MainActor @Sendable ([SavedEnvironment]) -> Void) async throws {
        guard clerk.session == nil || clerk.session?.id == current.id else { throw ConnectError.signedOut }
        listing = nil
        approvals = ConnectApprovals()
        try await auth.signOut(current, detach: detach)
        try await finishSignOut()
    }

    func cancelSwitch(_ change: EnvironmentAuth.AccountSwitch) async throws {
        guard session == change.session else { throw ConnectError.signedOut }
        try await auth.cancelSwitch(change)
        try await finishSignOut()
    }

    func finishSignOut() async throws {
        try await auth.finishSignOut { [self] id in
            chooseAccount = true
            if clerk.client?.sessions.contains(where: { $0.id == id && $0.status == .active }) == true {
                try await clerk.auth.signOut(sessionId: id)
            }
        }
    }

    func switchAccount(_ change: EnvironmentAuth.AccountSwitch,
                       detach: @MainActor @Sendable ([SavedEnvironment]) -> Void) async throws {
        guard session == change.session else { throw ConnectError.signedOut }
        listing = nil
        approvals = ConnectApprovals()
        try await auth.switchAccount(change, detach: detach)
    }

    private func token(for current: ConnectSession, refresh: Bool = true) async throws -> String {
        try Task.checkCancellation()
        // Match the other clients. A retry must not reuse a grant request's rejected token.
        guard session == current,
              let token = try await clerk.auth.getToken(.init(template: "t3-relay", skipCache: refresh)),
              session == current else {
            throw ConnectError.signedOut
        }
        return token
    }

    func environments(for current: ConnectSession) async throws -> [LinkedEnvironment] {
        try await auth.requireAccount(current.account)
        let result = try await relay.list(token: token(for: current))
        try Task.checkCancellation()
        guard session == current else { throw ConnectError.signedOut }
        listing = (current, result)
        chooseAccount = false
        return result
    }

    func hostRequests(for current: ConnectSession) async throws -> [ConnectHostRequest] {
        try await auth.requireAccount(current.account)
        let result = try await relay.hostRequests(token: token(for: current, refresh: false))
        guard session == current else { throw ConnectError.signedOut }
        return result
    }

    func decide(_ request: ConnectHostRequest, _ decision: ConnectRelay.Decision, for current: ConnectSession) async throws -> ConnectHostRequest {
        try await auth.requireAccount(current.account)
        let result = try await relay.decide(request, decision, token: token(for: current))
        guard session == current else { throw ConnectError.signedOut }
        return result
    }

    func deregister(_ machine: LinkedEnvironment, for current: ConnectSession) async throws {
        try await auth.requireAccount(current.account)
        try await relay.deregister(machine, token: token(for: current))
        guard session == current else { throw ConnectError.signedOut }
        approvals.forget(machine.environmentId)
        listing?.machines.removeAll { $0.environmentId == machine.environmentId }
        try await auth.deregistered(machine.environmentId, for: current)
    }

    func connect(environmentID: String) async throws -> SavedEnvironment {
        if !hasSession { try await clerk.refreshClient() }
        guard let current = session else { throw ConnectError.signedOut }
        let connection = try await auth.beginConnect(environmentID, account: current.account)
        return try await approvals.connect(environmentID: environmentID, session: current.id) {
            try await relay.grant(environmentID: environmentID, token: token(for: current), thumbprint: auth.thumbprint()) {
                [auth] url, accessToken in
                try await auth.proof(method: "POST", url: url, accessToken: accessToken)
            }
        } redeem: { grant in
            guard session == current else { throw ConnectError.signedOut }
            let saved = try await auth.connect(
                baseURL: grant.endpoint.httpBaseUrl,
                credential: grant.credential,
                for: connection
            )
            guard session == current else { throw ConnectError.signedOut }
            return saved
        }
    }
}
