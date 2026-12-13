import Foundation
import UIKit

struct SavedEnvironment: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let name: String
    let baseURL: URL
    let isCloud: Bool
    let permissions: Set<String>

    var address: String {
        let host = baseURL.host() ?? name
        return baseURL.port.map { host + ":" + String($0) } ?? host
    }
}

enum ReviewRoutingPermission: String, Codable, CaseIterable, Sendable {
    case off, read, readWrite = "read-write"
}

struct ReviewGrant: Equatable, Sendable {
    let routes: Set<SavedEnvironment>
    let access: ReviewRoutingPermission

    func allows(_ route: SavedEnvironment, write: Bool) -> Bool {
        guard routes.contains(route), route.permissions.contains("orchestration:read") else { return false }
        return write ? access == .readWrite && route.permissions.contains("source-control:write") : access != .off
    }
}

enum EnvironmentAuthError: LocalizedError, Equatable {
    case invalidLink, missingCode, differentEnvironment, differentAddress, incompatibleServer, keychain
    case approvalPending, unauthorized, notPaired, routeChanged, invalidResponse, http(Int)

    var errorDescription: String? {
        switch self {
        case .invalidLink: String(localized: "Enter a T3 Code pairing link or server address.")
        case .missingCode: String(localized: "Enter the pairing code from T3 Code.")
        case .differentEnvironment: String(localized: "The server at this address is a different environment.")
        case .differentAddress: String(localized: "This machine is already saved. In Settings, hold its name and choose Add route.")
        case .incompatibleServer: String(localized: "The server and this app use different versions of the T3 Code protocol.")
        case .keychain: String(localized: "Could not access the device Keychain. Unlock your device and try again.")
        case .approvalPending: String(localized: "Approve this device in Sharing & access on the host.")
        case .unauthorized: String(localized: "The server rejected this connection. Reconnect with T3 Connect or use a new pairing code.")
        case .notPaired: String(localized: "Connect to this environment first.")
        case .routeChanged: String(localized: "The connection changed. Check the routes and try again.")
        case .invalidResponse: String(localized: "The server did not send a valid T3 Code response.")
        case .http(let status): String(localized: "The server returned HTTP \(status).")
        }
    }
}

final class RejectRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

extension URLSession {
    static let signedAssets: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }()
}

actor EnvironmentAuth {
    static let shared = EnvironmentAuth()

    struct Session: Codable, Sendable {
        let environment: SavedEnvironment
        let token: String
        let expires: Date
        var reviewRoutingPermission: ReviewRoutingPermission?
        var refreshAt: Date { expires.addingTimeInterval(-60) }
    }

    private static let defaultHTTP: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 30
        return URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
    }()
    private let http: URLSession
    private let storageKey: String
    private let read: @Sendable (String) throws -> Data?
    private let write: @Sendable (Data?, String) throws -> Void
    private let discard: @Sendable (String) async throws -> Void
    // The device type stays the same across folds. Resolve it once so each
    // WebSocket ticket needn't wait for the first window to finish layout.
    private let isTablet = Task { @MainActor in UIDevice.current.userInterfaceIdiom == .pad }
    private var cached: [Session]?
    private var deviceKey: ProofKey?
    private var renewals: [SavedEnvironment: Task<Session, Error>] = [:]
    private struct ActiveRoute { weak var socket: SocketRoute? }
    private var fallbacks: [String: ActiveRoute] = [:]
    private var verified: [URL: String] = [:]
    private var cloudGeneration = 0
    private var removingCloud = false
    private var removing = Set<String>()
    private var routeVersions: [String: Int] = [:]

    init(storageKey: String = "environment-sessions",
         http: URLSession = EnvironmentAuth.defaultHTTP,
         read: @escaping @Sendable (String) throws -> Data? = { try Keychain.read($0) },
         write: @escaping @Sendable (Data?, String) throws -> Void = { try Keychain.write($0, for: $1) },
         discard: @escaping @Sendable (String) async throws -> Void = { try await discardLocalData($0) }) {
        self.storageKey = storageKey
        self.http = http
        self.read = read
        self.write = write
        self.discard = discard
        pendingCloudRemoval = UserDefaults.standard.stringArray(forKey: storageKey + ".pendingCloudRemoval")
    }

    // Keep the reset pending across launches if the Keychain is locked or a preview cannot be deleted.
    // An empty list still blocks cloud credentials until we can read the affected IDs.
    private var pendingCloudRemoval: [String]? {
        didSet { UserDefaults.standard.set(pendingCloudRemoval, forKey: storageKey + ".pendingCloudRemoval") }
    }

    private var needsCloudRemoval: Bool { pendingCloudRemoval != nil }

    // A failed or interrupted Clerk request must be retried before reopening that session.
    private(set) var pendingSignOut: String? {
        get { UserDefaults.standard.string(forKey: storageKey + ".pendingSignOut") }
        set { UserDefaults.standard.set(newValue, forKey: storageKey + ".pendingSignOut") }
    }

    private func key() throws -> ProofKey {
        if let deviceKey { return deviceKey }
        let key = try ProofKey.load(read: read, write: write)
        deviceKey = key
        return key
    }

    func thumbprint() throws -> String { try key().thumbprint }

    func proof(method: String, url: URL, accessToken: String? = nil) throws -> String {
        try key().sign(method: method, url: url, accessToken: accessToken)
    }

    private func sessions() throws -> [Session] {
        if let cached, !needsCloudRemoval { return cached }
        var entries = try cached ?? read(storageKey).map { try JSONDecoder().decode([Session].self, from: $0) } ?? []
        if let pending = pendingCloudRemoval, entries.contains(where: { $0.environment.isCloud }) {
            let cloud = Set(entries.filter { $0.environment.isCloud }.map(\.environment.id))
            for route in renewals.keys where route.isCloud { renewals.removeValue(forKey: route)?.cancel() }
            entries.removeAll { $0.environment.isCloud }
            for i in entries.indices where cloud.contains(entries[i].environment.id) { entries[i].reviewRoutingPermission = nil }
            pendingCloudRemoval = Array(cloud.union(pending).subtracting(entries.map(\.environment.id)))
        }
        cached = entries
        return entries
    }

    private func save(_ entries: [Session]) throws {
        // Consent covers all saved endpoints together. An address change revokes it even
        // when the new host advertises the same machine ID. Renewal and reordering keep it.
        let previous = try reviewGrants()
        let next = Dictionary(grouping: entries.map(\.environment), by: \.id).mapValues { Set($0) }
        var entries = entries
        for i in entries.indices {
            let id = entries[i].environment.id
            let grant = previous[id]
            entries[i].reviewRoutingPermission = grant?.routes == next[id] ? grant?.access : nil
        }
        try persist(entries)
    }

    private func persist(_ entries: [Session]) throws {
        try write(entries.isEmpty ? nil : JSONEncoder().encode(entries), storageKey)
        cached = entries
    }

    func reviewGrants() throws -> [String: ReviewGrant] {
        let available = try sessions().filter { !removing.contains($0.environment.id) }
        return Dictionary(grouping: available, by: \.environment.id).mapValues { entries in
            let choice = entries.first?.reviewRoutingPermission ?? .off
            let consistent = entries.allSatisfy { ($0.reviewRoutingPermission ?? .off) == choice }
            return ReviewGrant(routes: Set(entries.map(\.environment)), access: consistent ? choice : .off)
        }
    }

    func setReviewRoutingPermission(_ choice: ReviewRoutingPermission, for id: String, replacing expected: ReviewGrant) throws {
        guard try reviewGrants()[id] == expected else { throw EnvironmentAuthError.routeChanged }
        var entries = try sessions()
        for i in entries.indices where entries[i].environment.id == id { entries[i].reviewRoutingPermission = choice }
        try persist(entries)
    }

    private func session(_ id: String, route: SavedEnvironment? = nil) throws -> Session {
        guard !removing.contains(id), let entry = try sessions().first(where: {
            $0.environment.id == id && (route == nil || $0.environment == route)
        }) else {
            throw EnvironmentAuthError.notPaired
        }
        return entry
    }

    private func resetRoutes(_ id: String, keepingCloudRenewal: Bool = false) {
        for route in renewals.keys where route.id == id && !(keepingCloudRenewal && route.isCloud) {
            renewals.removeValue(forKey: route)?.cancel()
        }
        fallbacks.removeValue(forKey: id)?.socket?.retire()
    }

    func saved() async throws -> [SavedEnvironment] {
        if needsCloudRemoval && !removingCloud { try? await removeCloud { _ in } }
        return try selectedRoutes()
    }

    func savedConnections() async throws -> (selected: [SavedEnvironment], hasCloudRoutes: Bool, deregistered: Set<String>) {
        let selected = try await saved()
        // Deregistration keeps a tokenless owner for local drafts until sign-out.
        let removed = try sessions().compactMap { entry in
            entry.environment.isCloud && entry.token.isEmpty ? entry.environment.id : nil
        }
        return try (selected, hasCloudRoutes(), Set(removed))
    }

    // The first saved route is the user’s preference. A temporary fallback never changes that order.
    private func selectedRoutes() throws -> [SavedEnvironment] {
        var seen = Set<String>()
        return try sessions().map(\.environment).filter { seen.insert($0.id).inserted }
    }

    func routes(for id: String) throws -> [SavedEnvironment] {
        guard !removing.contains(id) else { throw EnvironmentAuthError.notPaired }
        return try sessions().compactMap { $0.environment.id == id ? $0.environment : nil }
    }

    private func hasCloudRoutes() throws -> Bool {
        try sessions().contains { $0.environment.isCloud }
    }

    private func fallbackID(for route: SavedEnvironment) -> UUID? {
        guard let socket = fallbacks[route.id]?.socket, socket.environment == route else { return nil }
        return socket.id
    }

    func selectRoute(_ route: SavedEnvironment, replacing expected: SavedEnvironment? = nil,
                     promoting socketID: UUID? = nil) async throws {
        let previous = try session(route.id).environment
        guard expected == nil || expected == previous else { throw EnvironmentAuthError.notPaired }
        guard previous != route else { return }
        let version = routeVersions[route.id]
        guard try sessions().contains(where: { $0.environment == route }) else { throw EnvironmentAuthError.notPaired }
        // A retired LAN address may now belong to a different machine. Only ask for
        // its public descriptor. Connect can resolve a moved tunnel during renewal.
        if !route.isCloud {
            _ = try await descriptor(at: route.baseURL, expectedID: route.id, timeout: 4)
        }
        try Task.checkCancellation()
        guard routeVersions[route.id] == version, try session(route.id).environment == previous else {
            throw EnvironmentAuthError.notPaired
        }
        // A route tapped while offline can become the live fallback during the descriptor check.
        guard socketID == fallbackID(for: route),
              socketID == nil || (!previous.isCloud && !route.isCloud && previous.permissions == route.permissions) else {
            throw EnvironmentAuthError.routeChanged
        }
        var entries = try sessions()
        guard let index = entries.firstIndex(where: { $0.environment == route }) else {
            throw EnvironmentAuthError.notPaired
        }
        let selected = entries.remove(at: index)
        try save([selected] + entries)
        verified[route.baseURL] = route.isCloud ? nil : route.id
        routeVersions[route.id, default: 0] += 1
        // The promoted socket already uses this address and its grant. HTTP now follows the saved order.
        if socketID != nil { fallbacks[route.id] = nil }
        else { resetRoutes(route.id) }
    }

    struct RouteRemoval: Equatable, Sendable {
        fileprivate let route: SavedEnvironment
        fileprivate let version: Int?
        fileprivate let socketID: UUID?
        var inUse: Bool { socketID != nil }
    }

    func prepareRouteRemoval(_ route: SavedEnvironment) throws -> RouteRemoval {
        guard try routes(for: route.id).dropFirst().contains(route) else { throw EnvironmentAuthError.routeChanged }
        return RouteRemoval(route: route, version: routeVersions[route.id], socketID: fallbackID(for: route))
    }

    func removeInactiveRoute(_ route: SavedEnvironment, confirmation: RouteRemoval? = nil) throws {
        // A reconnect can start using this address while the confirmation is open.
        let current = try prepareRouteRemoval(route)
        guard confirmation.map({ $0 == current }) ?? !current.inUse else { throw EnvironmentAuthError.routeChanged }
        try save(sessions().filter { $0.environment != route })
        routeVersions[route.id, default: 0] += 1
        renewals.removeValue(forKey: route)?.cancel()
        if fallbacks[route.id]?.socket?.environment == route {
            fallbacks.removeValue(forKey: route.id)?.socket?.retire()
        }
    }

    func deregistered(_ id: String, for current: ConnectSession) throws {
        try requireAccount(current.account)
        let saved = try sessions()
        guard let cloud = saved.first(where: { $0.environment.id == id && $0.environment.isCloud }) else { return }
        routeVersions[id, default: 0] += 1
        resetRoutes(id)
        var kept = saved.filter { $0.environment.id != id || !$0.environment.isCloud }
        if !kept.contains(where: { $0.environment.id == id }) {
            // Retain the owner of offline work so account switching and sign-out can still clear it.
            kept.append(Session(environment: cloud.environment, token: "", expires: .distantPast))
        }
        for i in kept.indices where kept[i].environment.id == id { kept[i].reviewRoutingPermission = nil }
        try persist(kept)
    }

    func remove(_ id: String) async throws {
        guard removing.insert(id).inserted else { throw CancellationError() }
        defer {
            removing.remove(id)
            routeVersions[id, default: 0] += 1
        }
        resetRoutes(id)
        try await discard(id)
        try save(sessions().filter { $0.environment.id != id })
    }

    struct AccountSwitch: Sendable {
        let session: ConnectSession
        fileprivate let previous: Data?
        fileprivate let generation: Int
    }

    // The Clerk session can change while the phone still owns the previous account's drafts.
    // Leave both the owner and the durable cleanup marker untouched until the user agrees.
    func prepareAccount(_ session: ConnectSession) async throws -> AccountSwitch? {
        if needsCloudRemoval { try await removeCloud { _ in } }
        try Task.checkCancellation()
        guard pendingSignOut != session.id else { throw ConnectError.signedOut }
        let previous = try read("connect-account")
        if previous == session.account { return nil }
        if try hasCloudRoutes() {
            return AccountSwitch(session: session, previous: previous, generation: cloudGeneration)
        }
        cloudGeneration += 1
        try write(session.account, "connect-account")
        return nil
    }

    func requireAccount(_ account: Data) throws {
        guard !needsCloudRemoval, try read("connect-account") == account else { throw ConnectError.signedOut }
    }

    func connectOnlyMachines(for session: ConnectSession) throws -> [SavedEnvironment] {
        try requireAccount(session.account)
        guard pendingSignOut != session.id else { throw ConnectError.signedOut }
        let direct = Set(try sessions().filter { !$0.environment.isCloud }.map(\.environment.id))
        return try selectedRoutes().filter { !direct.contains($0.id) }
    }

    private func validate(_ change: AccountSwitch) throws {
        guard change.generation == cloudGeneration, pendingSignOut != change.session.id,
              try read("connect-account") == change.previous else {
            throw ConnectError.signedOut
        }
    }

    func cancelSwitch(_ change: AccountSwitch) throws {
        try validate(change)
        pendingSignOut = change.session.id
    }

    func switchAccount(_ change: AccountSwitch, detach: @MainActor @Sendable ([SavedEnvironment]) -> Void) async throws {
        try Task.checkCancellation()
        try validate(change)
        try await removeCloud(nextAccount: change.session.account, detach: detach)
    }

    func signOut(_ session: ConnectSession, detach: @MainActor @Sendable ([SavedEnvironment]) -> Void) async throws {
        guard try read("connect-account") == session.account else { throw ConnectError.signedOut }
        try await removeCloud(signingOut: session.id, detach: detach)
    }

    func finishSignOut(_ endSession: @MainActor @Sendable (String) async throws -> Void) async throws {
        guard let id = pendingSignOut else { return }
        if needsCloudRemoval { try await removeCloud { _ in } }
        try await endSession(id)
        if pendingSignOut == id { pendingSignOut = nil }
    }

    private func removeCloud(nextAccount: Data? = nil, signingOut: String? = nil,
                             detach: @MainActor @Sendable ([SavedEnvironment]) -> Void) async throws {
        guard !removingCloud else { throw CancellationError() }
        removingCloud = true
        defer { removingCloud = false }
        cloudGeneration += 1
        pendingCloudRemoval = pendingCloudRemoval ?? []
        if let signingOut { pendingSignOut = signingOut }
        let direct: [SavedEnvironment]
        do { direct = try selectedRoutes() }
        catch {
            await detach([])
            throw error
        }
        await detach(direct)
        var failure: Error?
        do { try save(sessions()) } catch { failure = error }
        for id in pendingCloudRemoval ?? [] {
            do { try await discard(id) }
            catch { failure = failure ?? error }
        }
        if let failure { throw failure }
        try write(nextAccount, "connect-account")
        pendingCloudRemoval = nil
    }

    private static func discardLocalData(_ id: String) async throws {
        async let purge: Void = WorkspaceData.purgeCache(environmentID: id)
        let removedDrafts = await ComposerViewController.removeDrafts(environmentID: id)
        ReviewDrafts.remove(environmentID: id)
        ReviewSavedViews.remove(environmentID: id)
        SidebarTags.remove(for: id)
        QueuedTriage.save([], for: id)
        await ReadAloudPreferences.removeHost(for: id)
        await HomeShortcuts.update(removing: id)
        RecentChatID.remove(machine: id)
        UserDefaults.standard.removeObject(forKey: "openThread/" + id)
        try await SavedPages.remove(id)
        try await FileEdits.shared.remove(environment: id)
        try await purge
        if !removedDrafts { throw ComposerProblem("Couldn’t save") }
    }

    func pair(_ link: String, addingRouteTo machine: SavedEnvironment? = nil) async throws -> SavedEnvironment {
        let target = try PairingLink(link)
        return try await pair(baseURL: target.baseURL, credential: target.credential, addingRouteTo: machine)
    }

    func pair(baseURL: URL, credential: String, addingRouteTo machine: SavedEnvironment? = nil) async throws -> SavedEnvironment {
        try await redeem(baseURL: PairingLink.origin(baseURL), credential: credential, cloud: nil, addingRouteTo: machine)
    }

    struct CloudConnection: Sendable {
        fileprivate let id: String
        fileprivate let account: Data
        fileprivate let generation: Int
        fileprivate let version: Int
    }

    // Start before the relay request. An old grant must not undo Remove or a newer pairing.
    func beginConnect(_ id: String, account: Data) throws -> CloudConnection {
        try requireAccount(account)
        guard !removing.contains(id) else { throw CancellationError() }
        return CloudConnection(id: id, account: account, generation: cloudGeneration, version: routeVersions[id, default: 0])
    }

    func connect(baseURL: URL, credential: String, for cloud: CloudConnection) async throws -> SavedEnvironment {
        let origin = try PairingLink.origin(baseURL)
        guard origin.scheme == "https" else { throw EnvironmentAuthError.invalidLink }
        return try await redeem(baseURL: origin, credential: credential, cloud: cloud)
    }

    private func redeem(baseURL: URL, credential: String, cloud: CloudConnection?,
                        addingRouteTo machine: SavedEnvironment? = nil) async throws -> SavedEnvironment {
        let versions = routeVersions
        if let cloud {
            try requireAccount(cloud.account)
            guard cloud.generation == cloudGeneration, cloud.version == versions[cloud.id, default: 0] else {
                throw CancellationError()
            }
        }
        let code = credential.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !code.isEmpty else { throw EnvironmentAuthError.missingCode }
        let descriptor = try await descriptor(at: baseURL, expectedID: cloud?.id ?? machine?.id)
        let id = descriptor.environmentId
        // Finish a failed local cleanup before spending a one-use grant for the same host.
        if let pending = pendingCloudRemoval {
            guard cloud == nil else { throw CancellationError() }
            if pending.contains(descriptor.environmentId) { try await removeCloud { _ in } }
        }
        // Only Settings can target a saved machine. A link cannot authorize its own new address.
        // Recheck after the exchange in case the user removed or switched the route.
        func checkedSessions() throws -> [Session] {
            try Task.checkCancellation()
            guard !removing.contains(id), versions[id] == routeVersions[id] else { throw CancellationError() }
            let entries = try sessions()
            if let cloud {
                guard cloud.generation == cloudGeneration else { throw CancellationError() }
            } else if let machine {
                guard try session(id).environment == machine else { throw EnvironmentAuthError.notPaired }
            } else {
                let known = entries.filter { $0.environment.id == id }
                guard known.isEmpty || known.contains(where: { !$0.environment.isCloud && $0.environment.baseURL == baseURL }) else {
                    throw EnvironmentAuthError.differentAddress
                }
            }
            return entries
        }
        _ = try checkedSessions()
        let entry = try await exchange(
            baseURL: baseURL, id: id, name: descriptor.label,
            isCloud: cloud != nil, credential: code, renewing: false
        )
        var entries = try checkedSessions()
        if let pending = pendingCloudRemoval, entry.environment.isCloud || pending.contains(entry.environment.id) {
            throw CancellationError()
        }
        // Connect can move its tunnel. Each direct address owns a separate credential.
        entries.removeAll {
            $0.environment.id == id && $0.environment.isCloud == entry.environment.isCloud &&
                (entry.environment.isCloud || $0.environment.baseURL == baseURL)
        }
        try save([entry] + entries)
        verified[baseURL] = id
        routeVersions[id, default: 0] += 1
        resetRoutes(id, keepingCloudRenewal: entry.environment.isCloud)
        return entry.environment
    }

    private struct Descriptor: Decodable {
        let environmentId: String
        let label: String
        let orchestrationProtocolVersion: Int?
    }

    private func descriptor(at origin: URL, expectedID: String?, timeout: TimeInterval = 10) async throws -> Descriptor {
        let request = URLRequest(url: origin.appending(path: ".well-known/t3/environment"),
                                 cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        let result: Descriptor = try await receive(request)
        guard !result.environmentId.isEmpty else { throw EnvironmentAuthError.invalidResponse }
        guard expectedID == nil || expectedID == result.environmentId else {
            verified[origin] = nil
            throw EnvironmentAuthError.differentEnvironment
        }
        guard result.orchestrationProtocolVersion == 2 else { throw EnvironmentAuthError.incompatibleServer }
        return result
    }

    private struct Exchange: Decodable {
        let access_token: String
        let token_type: String
        let expires_in: TimeInterval
        let scope: String
    }

    private func exchange(
        baseURL: URL, id: String, name: String, isCloud: Bool, credential: String, renewing: Bool
    ) async throws -> Session {
        let url = baseURL.appending(path: "oauth/token")
        let access = "urn:ietf:params:oauth:token-type:access_token"
        let bootstrap = "urn:t3:params:oauth:token-type:environment-bootstrap"
        let tablet = await isTablet.value
        let fields = [
            "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
            "requested_token_type": access,
            "subject_token_type": renewing ? access : bootstrap,
            "subject_token": credential,
            "client_label": tablet ? String(localized: "T3 Code on iPad") : String(localized: "T3 Code on iPhone"),
            "client_device_type": tablet ? "tablet" : "mobile",
            "client_os": "iOS",
        ]
        var form = URLComponents()
        form.queryItems = fields.map { URLQueryItem(name: $0.key, value: $0.value) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = form.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B").data(using: .utf8)
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue(try proof(method: "POST", url: url), forHTTPHeaderField: "DPoP")
        try Task.checkCancellation()
        let token: Exchange = try await receive(request)
        guard token.token_type == "DPoP", !token.access_token.isEmpty, token.expires_in > 0 else {
            throw EnvironmentAuthError.invalidResponse
        }
        let env = SavedEnvironment(
            id: id, name: name, baseURL: baseURL, isCloud: isCloud,
            permissions: Set(token.scope.split(separator: " ").map(String.init))
        )
        return Session(environment: env, token: token.access_token, expires: Date().addingTimeInterval(token.expires_in))
    }

    private func fresh(_ entry: Session, rejected: String? = nil, recheckWithin timeout: TimeInterval? = nil) async throws -> Session {
        let env = entry.environment
        if let task = renewals[env] { return try await task.value }
        let usable = entry.refreshAt > Date() && entry.token != rejected
        if usable && timeout == nil && verified[env.baseURL] == env.id { return entry }
        let task = Task {
            // A direct address can move to another machine. Check it before either using
            // or renewing a grant. Connect handles a moved tunnel by obtaining a new grant.
            if usable || !env.isCloud {
                verified[env.baseURL] = nil
                do {
                    _ = try await descriptor(at: env.baseURL, expectedID: env.id, timeout: timeout ?? 10)
                    try Task.checkCancellation()
                    let current = try session(env.id, route: env)
                    verified[env.baseURL] = env.id
                    if usable { return current }
                } catch where env.isCloud && !Task.isCancelled {
                    return try await renew(entry)
                }
            }
            return try await renew(entry)
        }
        renewals[env] = task
        defer { if !task.isCancelled { renewals[env] = nil } }
        return try await task.value
    }

    private func renew(_ previous: Session) async throws -> Session {
        let env = previous.environment
        if env.isCloud {
            let renewed = try await ConnectClient.shared.connect(environmentID: env.id)
            try Task.checkCancellation()
            guard try session(env.id).environment == renewed else { throw CancellationError() }
            return try session(env.id)
        }
        let updated = try await exchange(
            baseURL: env.baseURL, id: env.id, name: env.name, isCloud: false,
            credential: previous.token, renewing: true
        )
        try Task.checkCancellation()
        let current = try session(env.id, route: env)
        guard current.token == previous.token else { throw CancellationError() }
        guard updated.environment.permissions == env.permissions else { throw EnvironmentAuthError.unauthorized }
        try save(sessions().map { $0.environment == env ? updated : $0 })
        return updated
    }

    func renewSession(for route: SavedEnvironment) async throws -> Date? {
        try Task.checkCancellation()
        let current = try session(route.id, route: fallbacks[route.id]?.socket?.environment)
        guard current.environment == route ||
                (route.isCloud && current.environment.isCloud && current.environment.permissions == route.permissions)
        else { return nil }
        return try await fresh(current).refreshAt
    }

    private func httpSession(_ id: String, rejected: Session? = nil) async throws -> Session {
        let current = try session(id, route: fallbacks[id]?.socket?.environment)
        if let rejected, current.environment != rejected.environment { throw CancellationError() }
        // A plain HTTP address may now name another machine, even while the socket is reconnecting.
        let entry = try await fresh(current, rejected: rejected?.token,
                                    recheckWithin: current.environment.baseURL.scheme == "http" ? 10 : nil)
        try Task.checkCancellation()
        let active = try session(id, route: fallbacks[id]?.socket?.environment)
        guard active.environment == entry.environment, active.token == entry.token else { throw CancellationError() }
        return entry
    }

    func request(for id: String, path: String, method: String = "GET") async throws -> URLRequest {
        try authorized(await httpSession(id), path: path, method: method)
    }

    private func authorized(_ entry: Session, path: String, method: String) throws -> URLRequest {
        let origin = entry.environment.baseURL
        guard path.hasPrefix("/"), !path.hasPrefix("//"),
              let url = URL(string: path, relativeTo: origin)?.absoluteURL,
              try PairingLink.origin(url) == origin else { throw EnvironmentAuthError.invalidLink }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("2", forHTTPHeaderField: "x-t3-orchestration-protocol")
        request.setValue("DPoP " + entry.token, forHTTPHeaderField: "Authorization")
        request.setValue(try proof(method: method, url: url, accessToken: entry.token), forHTTPHeaderField: "DPoP")
        return request
    }

    func data(
        for id: String, path: String, method: String = "GET", body: Data? = nil,
        contentType: String = "application/json"
    ) async throws -> Data {
        let entry = try await httpSession(id)
        var request = try authorized(entry, path: path, method: method)
        if let body {
            request.httpBody = body
            request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        do {
            return try await send(request)
        } catch EnvironmentAuthError.unauthorized where method == "GET" && body == nil {
            let renewed = try await httpSession(id, rejected: entry)
            return try await send(authorized(renewed, path: path, method: "GET"))
        }
    }

    // Only a workspace socket owns the HTTP route. A linked attachment can open a second RPC client.
    final class SocketRoute: Sendable {
        let id = UUID()
        let environment: SavedEnvironment
        fileprivate let retire: @Sendable () -> Void

        fileprivate init(_ environment: SavedEnvironment, retire: @escaping @Sendable () -> Void) {
            self.environment = environment
            self.retire = retire
        }
    }

    static func unreachable(_ error: Error) -> Bool {
        switch error {
        case let error as URLError:
            return [.cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .networkConnectionLost,
                    .notConnectedToInternet, .timedOut].contains(error.code)
        case EnvironmentAuthError.http(502), EnvironmentAuthError.http(503), EnvironmentAuthError.http(504): return true
        default: return false
        }
    }

    func webSocketRequest(for id: String, preferred: SavedEnvironment? = nil, startingAt: URL? = nil,
                          retire: @escaping @Sendable () -> Void = {}) async throws
        -> (request: URLRequest, route: SocketRoute, next: URL?) {
        let selected = try session(id).environment
        if let preferred, preferred != selected {
            guard preferred.id == id, preferred.isCloud && selected.isCloud,
                  preferred.permissions == selected.permissions else { throw EnvironmentAuthError.notPaired }
        }
        let version = routeVersions[id]
        let routes = try routes(for: id).filter { route in
            if route == selected { return true }
            return !selected.isCloud && !route.isCloud && route.permissions == selected.permissions &&
                (selected.baseURL.scheme != "https" || route.baseURL.scheme == "https") &&
                (!BrowserAddress.isLoopback(route.baseURL) || BrowserAddress.isLoopback(selected.baseURL))
        }
        let start = routes.firstIndex { $0.baseURL == startingAt } ?? 0
        let timeout: TimeInterval? = selected.isCloud ? nil : (routes.count > 1 ? 2.5 : 10)
        var firstFailure: Error?
        for index in start..<routes.count {
            let route = routes[index]
            do {
                var entry = try await fresh(session(id, route: route), recheckWithin: timeout)
                func check() throws {
                    try Task.checkCancellation()
                    let active = try session(id).environment
                    guard (route.isCloud ? active == entry.environment : (version == routeVersions[id] && active == selected)),
                          entry.environment.permissions == selected.permissions,
                          try session(id, route: entry.environment).token == entry.token else { throw CancellationError() }
                }
                let request: URLRequest
                do {
                    request = try await socket(entry, bounded: routes.count > 1, validate: check)
                } catch EnvironmentAuthError.unauthorized {
                    try check()
                    entry = try await fresh(entry, rejected: entry.token, recheckWithin: timeout)
                    request = try await socket(entry, bounded: routes.count > 1, validate: check)
                }
                try check()
                let socket = SocketRoute(entry.environment, retire: retire)
                if preferred != nil {
                    fallbacks[id] = index == 0 ? nil : ActiveRoute(socket: socket)
                }
                return (request, socket, routes.dropFirst(index + 1).first?.baseURL)
            } catch {
                try Task.checkCancellation()
                verified[route.baseURL] = nil
                guard version == routeVersions[id] || route.isCloud else { throw CancellationError() }
                // A bad secondary credential must not send the chosen address to the sign-in screen.
                if index > 0, let failure = error as? EnvironmentAuthError,
                   [.differentEnvironment, .unauthorized, .http(403)].contains(failure) {
                    firstFailure = firstFailure ?? URLError(.networkConnectionLost)
                    continue
                }
                guard Self.unreachable(error) else { throw error }
                firstFailure = firstFailure ?? error
            }
        }
        throw firstFailure ?? EnvironmentAuthError.notPaired
    }

    private func socket(_ entry: Session, bounded: Bool, validate: () throws -> Void) async throws -> URLRequest {
        struct Ticket: Decodable { let ticket: String }
        let path = "/api/auth/websocket-ticket"
        func ticket(_ path: String) async throws -> Ticket {
            try validate()
            var request = try authorized(entry, path: path, method: "POST")
            if bounded { request.timeoutInterval = 4 }
            return try await receive(request)
        }
        let result: Ticket
        do { result = try await ticket(path + "/rpc") }
        catch EnvironmentAuthError.http(404) { result = try await ticket(path) }
        let url = entry.environment.baseURL.appending(path: "ws")
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        parts?.scheme = url.scheme == "https" ? "wss" : "ws"
        let tablet = await isTablet.value
        parts?.queryItems = [
            .init(name: "wsTicket", value: result.ticket),
            .init(name: "orchestrationProtocol", value: "2"),
            .init(name: "clientCapabilities", value: "settingsSecretReferences,httpUsageLimitSources"),
            .init(name: "clientSurface", value: "mobile"),
            .init(name: "clientDeviceType", value: tablet ? "tablet" : "phone"),
            .init(name: "clientOs", value: "iOS"),
            .init(name: "connectionMethod", value: entry.environment.isCloud ? "relay" : "direct"),
        ]
        guard !result.ticket.isEmpty, let socketURL = parts?.url else { throw EnvironmentAuthError.invalidResponse }
        var request = URLRequest(url: socketURL)
        request.setValue(try proof(method: "GET", url: url, accessToken: result.ticket), forHTTPHeaderField: "DPoP")
        return request
    }

    private func receive<T: Decodable>(_ request: URLRequest) async throws -> T {
        let data = try await send(request)
        guard let result = try? JSONDecoder().decode(T.self, from: data) else {
            throw EnvironmentAuthError.invalidResponse
        }
        return result
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await http.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw EnvironmentAuthError.invalidResponse }
        switch response.statusCode {
        case 200..<300: return data
        case 401: throw EnvironmentAuthError.unauthorized
        case 403:
            let error = try? JSONDecoder().decode(JSON.self, from: data)
            if error?["code"].string == "connect_approval_pending" { throw EnvironmentAuthError.approvalPending }
            throw EnvironmentAuthError.http(403)
        default: throw EnvironmentAuthError.http(response.statusCode)
        }
    }
}
