import CryptoKit
import XCTest
@testable import T3Code

final class AuthTests: XCTestCase {
    private struct Store: Sendable {
        let key = UUID().uuidString
        var defaults: UserDefaults { UserDefaults(suiteName: key)! }
        var pending: String { key + ".pendingCloudRemoval" }

        @Sendable func read(_ name: String) -> Data? { defaults.data(forKey: name) }
        @Sendable func write(_ data: Data?, _ name: String) { defaults.set(data, forKey: name) }
        func clear() {
            defaults.removePersistentDomain(forName: key)
            UserDefaults.standard.removeObject(forKey: pending)
            UserDefaults.standard.removeObject(forKey: key + ".pendingSignOut")
        }
    }

    private func session(_ id: String, cloud: Bool) -> EnvironmentAuth.Session {
        let host = SavedEnvironment(id: id, name: id, baseURL: URL(string: "https://\(id).invalid/")!,
                                    isCloud: cloud, permissions: [])
        return .init(environment: host, token: "fixture", expires: .distantFuture)
    }

    func testNewAddressCannotReplaceASavedMachineAndALateGrantCannotRestoreIt() async throws {
        let store = Store()
        defer { store.clear() }
        let machine = session("studio", cloud: false)
        let account = Data("owner".utf8)
        store.write(try JSONEncoder().encode([machine]), store.key)
        store.write(account, "connect-account")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ClaimedMachine.self]
        let auth = EnvironmentAuth(storageKey: store.key, http: URLSession(configuration: config),
                                   read: store.read, write: store.write, discard: { _ in })
        let other = try PairingLink.address("https://other.invalid")
        do {
            _ = try await auth.pair("https://other.invalid/pair?routeFor=studio#token=one-use-code")
            XCTFail("The descriptor must not replace the saved address")
        } catch EnvironmentAuthError.differentAddress {}
        let saved = try await auth.saved()
        XCTAssertEqual(saved, [machine.environment])

        let connecting = try await auth.beginConnect("studio", account: account)
        try await auth.remove("studio")
        do {
            _ = try await auth.connect(baseURL: other, credential: "late-grant", for: connecting)
            XCTFail("An outstanding grant must not restore a removed machine")
        } catch is CancellationError {}
        let remaining = try await auth.saved()
        XCTAssertTrue(remaining.isEmpty)
    }

    @MainActor
    func testAddingARouteChecksTheMachineAndKeepsCredentialsWithTheirAddresses() async throws {
        let store = Store()
        defer { store.clear() }
        let owner = ConnectSession(id: "session", account: Data("owner".utf8))
        let direct = session("studio", cloud: false)
        let cloud = session("studio", cloud: true)
        let laptop = session("laptop", cloud: false)
        store.write(try JSONEncoder().encode([cloud, direct, laptop]), store.key)
        store.write(owner.account, "connect-account")
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ClaimedMachine.self]
        let auth = EnvironmentAuth(storageKey: store.key, http: URLSession(configuration: config),
                                   read: store.read, write: store.write, discard: { _ in XCTFail("Discarded drafts") })
        do {
            _ = try await auth.pair("https://other.invalid/pair#token=wrong", addingRouteTo: laptop.environment)
            XCTFail("A route for a different machine must fail before spending the code")
        } catch EnvironmentAuthError.differentEnvironment {}
        func grant() async throws -> ReviewGrant {
            let grants = try await auth.reviewGrants()
            return try XCTUnwrap(grants["studio"])
        }
        let before = try await grant()
        XCTAssertEqual(before.access, .off)
        try await auth.setReviewRoutingPermission(.readWrite, for: "studio", replacing: before)
        let connecting = try await auth.beginConnect("studio", account: owner.account)
        let lan = try await auth.pair("http://lan.invalid/pair#token=code", addingRouteTo: cloud.environment)
        let added = try await auth.routes(for: "studio")
        XCTAssertEqual(added, [lan, cloud.environment, direct.environment])
        let afterAdd = try await grant()
        XCTAssertEqual(afterAdd.access, .off)
        do {
            try await auth.setReviewRoutingPermission(.readWrite, for: "studio", replacing: before)
            XCTFail("An open settings page must not authorize a new address")
        } catch EnvironmentAuthError.routeChanged {}
        try await auth.setReviewRoutingPermission(.read, for: "studio", replacing: afterAdd)
        do {
            _ = try await auth.connect(baseURL: cloud.environment.baseURL, credential: "late-grant", for: connecting)
            XCTFail("A pending Connect grant must not take over the selected route")
        } catch is CancellationError {}
        let local = try await auth.request(for: "studio", path: "/test")
        XCTAssertEqual(local.url?.absoluteString, "http://lan.invalid/test")
        XCTAssertEqual(local.value(forHTTPHeaderField: "Authorization"), "DPoP paired")
        try await auth.selectRoute(direct.environment)
        let reordered = try await grant()
        XCTAssertEqual(reordered.access, .read)
        let original = try await auth.request(for: "studio", path: "/test")
        XCTAssertEqual(original.url?.absoluteString, "https://studio.invalid/test")
        XCTAssertEqual(original.value(forHTTPHeaderField: "Authorization"), "DPoP fixture")
        try await auth.signOut(owner) { XCTAssertEqual($0, [direct.environment, laptop.environment]) }
        let remaining = try await auth.routes(for: "studio")
        XCTAssertEqual(remaining, [direct.environment, lan])
        let signedOut = try await grant()
        XCTAssertEqual(signedOut.access, .off)
        try await auth.setReviewRoutingPermission(.readWrite, for: "studio", replacing: signedOut)
        try await auth.removeInactiveRoute(lan)
        let routes = try await auth.routes(for: "studio")
        XCTAssertEqual(routes, [direct.environment])
        let reloaded = try await EnvironmentAuth(storageKey: store.key, read: store.read, write: store.write).reviewGrants()
        XCTAssertEqual(reloaded["studio"]?.access, .off)
    }

    func testFallbackChecksTheMachineAndUsesOnlyItsOwnMatchingGrant() async throws {
        let store = Store()
        defer { store.clear() }
        func route(_ host: String, _ permissions: Set<String> = ["orchestration:read"]) -> EnvironmentAuth.Session {
            let env = SavedEnvironment(id: "studio", name: "Studio", baseURL: URL(string: "https://\(host).invalid/")!,
                                       isCloud: false, permissions: permissions)
            return .init(environment: env, token: host, expires: .distantFuture)
        }
        let saved = [route("offline"), route("admin", ["orchestration:read", "orchestration:operate"]),
                     route("reassigned"), route("alternate")]
        store.write(try JSONEncoder().encode(saved), store.key)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ClaimedMachine.self]
        let auth = EnvironmentAuth(storageKey: store.key, http: URLSession(configuration: config),
                                   read: store.read, write: store.write)
        let (request, active, _) = try await auth.webSocketRequest(for: "studio", preferred: saved[0].environment)
        XCTAssertEqual(request.url?.host, "alternate.invalid")
        let http = try await auth.request(for: "studio", path: "/test")
        XCTAssertEqual(http.url?.host, "alternate.invalid")
        XCTAssertEqual(http.value(forHTTPHeaderField: "Authorization"), "DPoP alternate")
        XCTAssertEqual(active.environment, saved[3].environment)
        let routes = try await auth.routes(for: "studio")
        XCTAssertEqual(routes, saved.map(\.environment))
    }

    @MainActor
    func testDeregisterKeepsDirectAccessAndOfflineWorkUntilSignOut() async throws {
        let store = Store()
        defer { store.clear() }
        let owner = ConnectSession(id: "session", account: Data("owner".utf8))
        let direct = session("both", cloud: false)
        let cloud = session("cloud", cloud: true)
        store.write(try JSONEncoder().encode([cloud, session("both", cloud: true), direct]), store.key)
        store.write(owner.account, "connect-account")
        let auth = EnvironmentAuth(storageKey: store.key, read: store.read, write: store.write,
                                   discard: { store.defaults.set($0, forKey: "discarded") })
        try await auth.deregistered("both", for: owner)
        try await auth.deregistered("cloud", for: owner)
        let kept = try JSONDecoder().decode([EnvironmentAuth.Session].self, from: XCTUnwrap(store.read(store.key)))
        XCTAssertEqual(kept.map(\.environment), [direct.environment, cloud.environment])
        XCTAssertEqual(kept.map(\.token), [direct.token, ""])
        XCTAssertNil(store.defaults.string(forKey: "discarded"))
        var detached: [SavedEnvironment] = []
        try await auth.signOut(owner) { detached = $0 }
        XCTAssertEqual(detached, [direct.environment])
        XCTAssertEqual(store.defaults.string(forKey: "discarded"), "cloud")
    }

    @MainActor
    func testDifferentAccountCannotUseOrRemoveCloudRoutesUntilConfirmed() async throws {
        let store = Store()
        defer { store.clear() }
        let owner = ConnectSession(id: "renewed", account: Data("original".utf8))
        let other = ConnectSession(id: "new", account: Data("other".utf8))
        let direct = session("both", cloud: false)
        let entries = [session("cloud", cloud: true), session("both", cloud: true), direct]
        store.write(try JSONEncoder().encode(entries), store.key)
        store.write(owner.account, "connect-account")
        func open() -> EnvironmentAuth {
            EnvironmentAuth(storageKey: store.key, read: store.read, write: store.write,
                            discard: { store.defaults.set($0, forKey: "discarded") })
        }

        let first = open()
        let prompt = try await first.prepareAccount(other)
        let affected = try await first.connectOnlyMachines(for: owner)
        XCTAssertEqual(affected, [entries[0].environment])
        do {
            _ = try await first.connectOnlyMachines(for: other)
            XCTFail("A different account must not see local work before a switch")
        } catch ConnectError.signedOut {}
        try await first.cancelSwitch(XCTUnwrap(prompt))
        XCTAssertNil(UserDefaults.standard.object(forKey: store.pending))
        do {
            try await first.requireAccount(other.account)
            XCTFail("An unconfirmed account must not mint grants")
        } catch ConnectError.signedOut {}

        // Close during cancellation. Only the new Clerk session should be signed out on relaunch.
        let restored = open()
        var signedOut: String?
        try await restored.finishSignOut { signedOut = $0 }
        XCTAssertEqual(signedOut, other.id)
        let same = try await restored.prepareAccount(owner)
        XCTAssertNil(same)
        let saved = try await restored.saved()
        XCTAssertEqual(saved, entries.prefix(2).map(\.environment))
        XCTAssertNil(store.defaults.object(forKey: "discarded"))

        let retry = try await restored.prepareAccount(other)
        let change = try XCTUnwrap(retry)
        try await restored.switchAccount(change) { XCTAssertEqual($0, [direct.environment]) }
        XCTAssertEqual(store.defaults.string(forKey: "discarded"), "cloud")
        try await restored.requireAccount(other.account)
        let remaining = try await restored.saved()
        XCTAssertEqual(remaining, [direct.environment])

        // Only direct routes remain. Returning to the original owner must not revive the old alert.
        let back = try await restored.prepareAccount(owner)
        XCTAssertNil(back)
        do {
            try await restored.switchAccount(change) { _ in XCTFail("Stale confirmation detached the new account") }
            XCTFail("A stale confirmation must fail")
        } catch ConnectError.signedOut {}
    }

    @MainActor
    func testCloudRemovalDetachesBeforeCleanupAndSurvivesFailedWritesAndRelaunch() async throws {
        let store = Store()
        defer { store.clear() }
        let owner = ConnectSession(id: "session", account: Data("owner".utf8))
        let direct = session("both", cloud: false)
        let entries = [session("both", cloud: true), direct, session("cloud", cloud: true)]
        store.write(try JSONEncoder().encode(entries), store.key)
        store.write(owner.account, "connect-account")
        let failing = EnvironmentAuth(storageKey: store.key, read: store.read,
                                      write: { _, _ in throw EnvironmentAuthError.keychain },
                                      discard: { id in
                                          XCTAssertEqual(id, "cloud")
                                          throw CocoaError(.fileWriteNoPermission)
                                      })
        let initial = try await failing.saved()
        XCTAssertEqual(initial.map(\.id), ["both", "cloud"])
        var detached: [SavedEnvironment]?
        do {
            try await failing.signOut(owner) { detached = $0 }
            XCTFail("A failed write must be reported")
        } catch EnvironmentAuthError.keychain {}
        XCTAssertEqual(detached, [direct.environment])

        let relaunched = EnvironmentAuth(storageKey: store.key, read: store.read, write: store.write,
            discard: { id in
                XCTAssertEqual(id, "cloud")
                throw CocoaError(.fileWriteNoPermission)
            })
        let remaining = try await relaunched.saved()
        XCTAssertEqual(remaining, [direct.environment])
        XCTAssertEqual(UserDefaults.standard.stringArray(forKey: store.pending), ["cloud"])
        let repaired = EnvironmentAuth(storageKey: store.key, read: store.read, write: store.write,
            discard: { XCTAssertEqual($0, "cloud") })
        let restored = try await repaired.saved()
        XCTAssertEqual(restored, [direct.environment])
        XCTAssertNil(UserDefaults.standard.object(forKey: store.pending))
        XCTAssertNil(store.read("connect-account"))
        let data = try XCTUnwrap(store.read(store.key))
        XCTAssertEqual(try JSONDecoder().decode([EnvironmentAuth.Session].self, from: data).map(\.environment),
                       [direct.environment])

        do {
            try await repaired.finishSignOut { _ in throw URLError(.notConnectedToInternet) }
            XCTFail("Clerk sign-out failed")
        } catch let error as URLError where error.code == .notConnectedToInternet {}
        do {
            _ = try await repaired.prepareAccount(owner)
            XCTFail("Do not reopen a session waiting for sign-out")
        } catch ConnectError.signedOut {}
        var signedOut: String?
        try await repaired.finishSignOut { signedOut = $0 }
        XCTAssertEqual(signedOut, owner.id)
        try await repaired.finishSignOut { _ in XCTFail("Already signed out") }
    }

    func testHostedPairingInsideAppLinkUsesTheBackendAndDecodesTheCodeOnce() throws {
        let inner = "https://app.t3.codes/pair?host=https%3A%2F%2FMac.example%3A443%2F#token=ABC%2B123"
        for scheme in ["t3code", "t3code-native"] {
            var link = URLComponents(string: "\(scheme)://pair")!
            link.queryItems = [.init(name: "pairingUrl", value: inner)]
            let parsed = try PairingLink(XCTUnwrap(link.string))
            XCTAssertEqual(parsed.baseURL.absoluteString, "https://mac.example/")
            XCTAssertEqual(parsed.credential, "ABC+123")
        }
    }

    func testManualAddressDoesNotTakeAnAlternateHostFromTheQuery() throws {
        let address = try PairingLink.address("192.168.1.2:3773/pair?host=other.example#token=unused")
        XCTAssertEqual(address.absoluteString, "http://192.168.1.2:3773/")
        XCTAssertEqual(try PairingLink.address("my-mac.local").absoluteString, "https://my-mac.local/")
        XCTAssertEqual(try PairingLink("http://[::1]:3773/pair#token=123").baseURL.absoluteString, "http://[::1]:3773/")
        XCTAssertThrowsError(try PairingLink("file:///pair#token=123"))
        XCTAssertThrowsError(try PairingLink("https://name@host.example/#token=123"))
        XCTAssertThrowsError(try PairingLink("https://host.example/pair"))
    }

    func testProofBindsTheMethodPathAndTokenToTheSameDeviceKey() throws {
        let key = P256.Signing.PrivateKey()
        let signer = try ProofKey(key)
        let url = try XCTUnwrap(URL(string: "https://Host.example:443/api/a%20b?cursor=4#ignored"))
        let proof = try signer.sign(method: "post", url: url, accessToken: "example")
        let parts = proof.split(separator: ".")
        guard parts.count == 3 else { return XCTFail("Expected a compact JWT") }

        let header = try JSON(data: decode(parts[0]))
        let body = try JSON(data: decode(parts[1]))
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: decode(parts[2]))
        let input = Data(parts.prefix(2).joined(separator: ".").utf8)
        XCTAssertTrue(key.publicKey.isValidSignature(signature, for: input))
        XCTAssertEqual(header["typ"], "dpop+jwt")
        XCTAssertEqual(header["alg"], "ES256")
        let x = try XCTUnwrap(header["jwk"]["x"].string)
        let y = try XCTUnwrap(header["jwk"]["y"].string)
        let canonical = #"{"crv":"P-256","kty":"EC","x":"\#(x)","y":"\#(y)"}"#
        XCTAssertEqual(try decode(signer.thumbprint[...]), Data(SHA256.hash(data: Data(canonical.utf8))))
        XCTAssertEqual(body["htm"], "POST")
        XCTAssertEqual(body["htu"], "https://host.example/api/a%20b")
        XCTAssertEqual(body["ath"], "UNhY4JhezH9gQYqvDMWrWH9CwlcKiECVqejMrND2VFw")

        let next = try signer.sign(method: "POST", url: url).split(separator: ".")
        let nextBody = try JSON(data: decode(next[1]))
        XCTAssertNotEqual(nextBody["jti"], body["jti"])
        XCTAssertNil(nextBody.object?["ath"])
    }

    private func decode(_ segment: Substring) throws -> Data {
        var base64 = segment.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while !base64.count.isMultiple(of: 4) { base64.append("=") }
        return try XCTUnwrap(Data(base64Encoded: base64))
    }
}

private final class ClaimedMachine: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url else { return }
        let response: String
        if url.path == "/.well-known/t3/environment", request.httpMethod == "GET" {
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            if url.host == "offline.invalid" {
                client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
                return
            }
            let id = url.host == "reassigned.invalid" ? "someone-else" : "studio"
            response = #"{"environmentId":"\#(id)","label":"Mac","orchestrationProtocolVersion":2}"#
        } else if url.host == "alternate.invalid", url.path == "/api/auth/websocket-ticket/rpc" {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "DPoP alternate")
            response = #"{"ticket":"fixture"}"#
        } else if url.host == "lan.invalid", url.path == "/oauth/token", request.httpMethod == "POST" {
            response = #"{"access_token":"paired","token_type":"DPoP","expires_in":3600,"scope":"orchestration:read"}"#
        } else {
            XCTFail("An unverified or broader route must not receive credentials")
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                            cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(response.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
