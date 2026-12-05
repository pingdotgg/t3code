import ClerkKit
import Foundation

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

    private init() {}

    var email: String? { clerk.user?.primaryEmailAddress?.emailAddress }
    var hasSession: Bool { clerk.session?.status == .active }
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
        return hasSession
    }

    func signIn(provider: String? = nil) async throws {
        if let provider {
            _ = try await clerk.auth.signInWithOAuth(provider: OAuthProvider(strategy: provider))
        } else {
            try await clerk.auth.startHostedAuth()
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

    func signOut(detach: @MainActor @Sendable ([SavedEnvironment]) -> Void) async throws {
        if clerk.session != nil { try await clerk.auth.signOut() }
        approvals = ConnectApprovals()
        try await auth.removeCloud(detach: detach)
        try Keychain.write(nil, for: "connect-account")
    }

    // Clerk sessions can expire between launches. Never retain the last user's
    // environment credentials if the next sign-in belongs to a different account.
    func removePreviousAccountIfNeeded(detach: @MainActor @Sendable ([SavedEnvironment]) -> Void) async throws -> Bool {
        guard let id = clerk.user?.id else { throw ConnectError.signedOut }
        let account = Data(id.utf8)
        let previous = try Keychain.read("connect-account")
        let pending = await auth.needsCloudRemoval
        guard previous != account || pending else { return false }
        approvals = ConnectApprovals()
        try await auth.removeCloud(detach: detach)
        try Keychain.write(account, for: "connect-account")
        return previous != nil
    }

    private func token() async throws -> String {
        // Match the other clients. A retry must not reuse a grant request's rejected token.
        guard let token = try await clerk.auth.getToken(.init(template: "t3-relay", skipCache: true)) else {
            throw ConnectError.signedOut
        }
        return token
    }

    func environments() async throws -> [LinkedEnvironment] {
        try await relay.list(token: token())
    }

    func connect(environmentID: String) async throws -> SavedEnvironment {
        if !hasSession { try await clerk.refreshClient() }
        guard let session = clerk.session?.id, hasSession, let id = clerk.user?.id,
              try Keychain.read("connect-account") == Data(id.utf8) else { throw ConnectError.signedOut }
        return try await approvals.connect(environmentID: environmentID, session: session) {
            try await relay.grant(environmentID: environmentID, token: token(), thumbprint: auth.thumbprint()) {
                [auth] url, accessToken in
                try await auth.proof(method: "POST", url: url, accessToken: accessToken)
            }
        } redeem: { grant in
            guard clerk.session?.id == session else { throw ConnectError.signedOut }
            let saved = try await auth.connect(
                baseURL: grant.endpoint.httpBaseUrl,
                environmentID: environmentID,
                credential: grant.credential
            )
            guard clerk.session?.id == session else { throw ConnectError.signedOut }
            return saved
        }
    }
}
