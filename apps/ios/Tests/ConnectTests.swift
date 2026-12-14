import UIKit
import XCTest
@testable import T3Code

final class ConnectTests: XCTestCase {
    private func machine(_ id: String) -> SavedEnvironment {
        SavedEnvironment(id: id, name: "Mac", baseURL: URL(string: "https://\(id).invalid")!,
                         isCloud: true, permissions: [])
    }

    @MainActor
    func testApprovalAndOfflineMachineDoNotBlockOtherConnections() async throws {
        let requests = ConnectRequests()
        var saved: [String] = []
        let ready = machine("ready")
        let waiting = machine("waiting")
        let (gate, release) = AsyncStream<Void>.makeStream()
        let slow = requests.start(waiting.id) {
            for await _ in gate { break }
            throw EnvironmentAuthError.approvalPending
        } approvalCode: { "2345-6789" } saved: { saved.append($0.id) } changed: {}
        let duplicate = requests.start(waiting.id) {
            XCTFail("Started a second grant on the same host")
            return waiting
        } approvalCode: { "" } saved: { _ in } changed: {}
        XCTAssertEqual(slow, duplicate)
        await requests.start("offline") {
            throw ConnectError.offline
        } approvalCode: { "" } saved: { _ in XCTFail() } changed: {}.value
        await requests.start(ready.id) { ready } approvalCode: { "" } saved: { saved.append($0.id) } changed: {}.value
        XCTAssertTrue(requests.busy)
        XCTAssertEqual(saved, [ready.id])
        release.finish()
        await slow.value
        XCTAssertFalse(requests.busy)
        guard case .approval("2345-6789") = requests.states[waiting.id] else { return XCTFail("Missing host approval") }
        await requests.start(waiting.id) { waiting } approvalCode: { "" } saved: { saved.append($0.id) } changed: {}.value
        XCTAssertEqual(saved, [ready.id, waiting.id])
        XCTAssertNil(requests.states[waiting.id])
        guard case .failed(let message) = requests.states["offline"] else { return XCTFail("Missing host error") }
        XCTAssertEqual(message, ConnectError.offline.localizedDescription)
    }

    @MainActor
    func testCancelledRequestCannotReplaceANewerApproval() async {
        let requests = ConnectRequests()
        let (started, signal) = AsyncStream<CheckedContinuation<Void, Never>>.makeStream()
        let old = requests.start("a") {
            await withCheckedContinuation { continuation in signal.yield(continuation) }
            throw ConnectError.offline
        } approvalCode: { "" } saved: { _ in XCTFail() } changed: {}
        var iterator = started.makeAsyncIterator()
        let release = await iterator.next()
        signal.finish()
        requests.cancel("a")
        await requests.start("a") {
            throw EnvironmentAuthError.approvalPending
        } approvalCode: { "ABCD-EFGH" } saved: { _ in XCTFail() } changed: {}.value
        release?.resume()
        await old.value
        guard case .approval("ABCD-EFGH") = requests.states["a"] else { return XCTFail("Stale request won") }
        requests.cancelAll()
        XCTAssertTrue(requests.states.isEmpty)
    }

    @MainActor
    func testWelcomeOffersDoneWhenASavedMachineIsEnabledAgain() throws {
        var opened: [String] = []
        var enabled = false
        let accounts = AccountsViewController(workspace: nil, onConnected: { opened.append($0.id) },
                                              onRemoved: {}, onChangedAccount: {})
        accounts.isEnabled = { _ in enabled }
        accounts.onSetEnabled = { _, value in enabled = value }
        accounts.loadViewIfNeeded()
        accounts.didSave(machine("a"))
        XCTAssertNil(accounts.navigationItem.rightBarButtonItem)
        accounts.setEnabled("a", true)
        XCTAssertTrue(opened.isEmpty)
        let done = try XCTUnwrap(accounts.navigationItem.rightBarButtonItem?.primaryAction)
        UIButton(primaryAction: done).sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(opened, ["a"])
        accounts.setEnabled("a", false)
        XCTAssertNil(accounts.navigationItem.rightBarButtonItem)
    }

    @MainActor
    private func machineSwitch(in row: UITableViewCell) throws -> UISwitch {
        let controls = try XCTUnwrap(row.accessoryView as? UIStackView)
        return try XCTUnwrap(controls.arrangedSubviews.last as? UISwitch)
    }

    @MainActor
    func testSettingsAddsEachMachineImmediatelyAndOnlyOpensOnDone() throws {
        var opened: [String] = []
        var enabled: Set<String> = []
        let accounts = AccountsViewController(workspace: nil, onConnected: { opened.append($0.id) },
                                              onRemoved: {}, onChangedAccount: {})
        accounts.onSaved = { enabled.insert($0.id) }
        accounts.isEnabled = { enabled.contains($0) }
        accounts.onSetEnabled = { id, on in
            if on { enabled.insert(id) } else { enabled.remove(id) }
        }
        accounts.status = { $0 == "a" ? "Ready" : "Waiting" }
        accounts.didSave(machine("a"))
        accounts.didSave(machine("b"))
        XCTAssertEqual(enabled, ["a", "b"])
        XCTAssertTrue(opened.isEmpty)
        let row = accounts.tableView(accounts.tableView, cellForRowAt: IndexPath(row: 0, section: 0))
        let content = try XCTUnwrap(row.contentConfiguration as? UIListContentConfiguration)
        let name = MachineInbox.name(machine("b"), among: accounts.saved)
        XCTAssertEqual(content.text, name)
        XCTAssertTrue(content.secondaryText?.contains("Waiting") == true)
        XCTAssertTrue(content.secondaryText?.contains("b.invalid") == true)
        let toggle = try machineSwitch(in: row)
        XCTAssertTrue(toggle.accessibilityLabel?.contains(name) == true)
        XCTAssertTrue(toggle.isOn)
        toggle.isOn = false
        toggle.sendActions(for: .valueChanged)
        XCTAssertEqual(enabled, ["a"])
        XCTAssertEqual(accounts.saved.count, 2)
        XCTAssertTrue(opened.isEmpty)
        accounts.finishConnecting()
        XCTAssertEqual(opened, ["a"])
    }

    @MainActor
    func testConnectListsSavedAndAvailableMachinesTogetherWithoutReauthorizingSavedOnes() throws {
        let accounts = AccountsViewController(workspace: nil, onConnected: { _ in XCTFail() },
                                              onRemoved: {}, onChangedAccount: {})
        var enabled = true
        accounts.isEnabled = { _ in enabled }
        accounts.onSetEnabled = { id, on in
            XCTAssertEqual(id, "a")
            enabled = on
        }
        let page = ConnectViewController(accounts: accounts)
        page.loadViewIfNeeded()
        let route = try XCTUnwrap(URL(string: "https://mac.invalid:47325"))
        page.show([.init(environmentId: "a", label: "Mac", endpoint: nil),
                   .init(environmentId: "b", label: "Mac", endpoint: .init(httpBaseUrl: route))], email: nil)
        let first = IndexPath(row: 0, section: 0)
        let second = IndexPath(row: 1, section: 0)
        let initial = page.tableView(page.tableView, cellForRowAt: first)
        let name = try XCTUnwrap((initial.contentConfiguration as? UIListContentConfiguration)?.text)
        let available = page.tableView(page.tableView, cellForRowAt: second)
        let content = try XCTUnwrap(available.contentConfiguration as? UIListContentConfiguration)
        let other = try XCTUnwrap(content.text)
        XCTAssertNotEqual(name, other)
        XCTAssertTrue(content.secondaryText?.contains("mac.invalid:47325") == true)
        let toggle = try machineSwitch(in: available)
        XCTAssertTrue(toggle.accessibilityLabel?.contains(other) == true)
        XCTAssertFalse(toggle.isOn)

        accounts.didSave(machine("a"))
        let connected = page.tableView(page.tableView, cellForRowAt: first)
        XCTAssertEqual((connected.contentConfiguration as? UIListContentConfiguration)?.text, name)
        XCTAssertTrue(try machineSwitch(in: connected).isOn)
        page.tableView(page.tableView, didSelectRowAt: first)
        XCTAssertFalse(enabled)
        page.tableView(page.tableView, didSelectRowAt: first)
        XCTAssertTrue(enabled)
    }

    @MainActor
    func testSelectedServerUsesOneGrantThroughApprovalThenMintsAgain() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RelayFixture.self]
        let relay = ConnectRelay(origin: URL(string: "https://relay.invalid")!, session: URLSession(configuration: config))
        let environments = try await relay.list(token: "session")
        XCTAssertEqual(environments.map(\.label), ["Computer 2", "Computer 10"])
        let id = try XCTUnwrap(environments.last?.environmentId)
        let approvals = ConnectApprovals()
        var minted = 0
        func connect(approved: Bool) async throws -> SavedEnvironment {
            try await approvals.connect(environmentID: id, session: "account") {
                minted += 1
                return try await relay.grant(environmentID: id, token: "session", thumbprint: "key") { url, access in
                    if url.path == "/v1/client/dpop-token" {
                        XCTAssertNil(access)
                        return "exchange-proof"
                    }
                    XCTAssertEqual(access, "relay")
                    return "bound-proof"
                }
            } redeem: { grant in
                XCTAssertEqual(grant.environmentId, id)
                XCTAssertEqual(grant.endpoint.httpBaseUrl.host, "host.invalid")
                XCTAssertEqual(grant.credential, "bootstrap")
                if !approved { throw EnvironmentAuthError.approvalPending }
                return SavedEnvironment(id: id, name: "Computer 10", baseURL: grant.endpoint.httpBaseUrl,
                                        isCloud: true, permissions: [])
            }
        }
        do {
            _ = try await connect(approved: false)
            XCTFail("Expected the host to require approval")
        } catch EnvironmentAuthError.approvalPending {}
        let saved = try await connect(approved: true)
        XCTAssertEqual(saved.id, "demo")
        XCTAssertEqual(minted, 1)
        _ = try await connect(approved: true)
        XCTAssertEqual(minted, 2)
    }

    @MainActor
    func testPendingApprovalExpiresAndCannotMoveBetweenSessions() async throws {
        let approvals = ConnectApprovals()
        let start = try Date("2026-01-01T00:00:00Z", strategy: .iso8601)
        var minted = 0
        func waitForApproval(session: String, after seconds: TimeInterval) async throws {
            let now = start.addingTimeInterval(seconds)
            do {
                _ = try await approvals.connect(environmentID: "demo", session: session, now: now) {
                    minted += 1
                    return .init(environmentId: "demo", endpoint: .init(httpBaseUrl: URL(string: "https://host.invalid")!),
                                 credential: "fixture", expiresAt: now.addingTimeInterval(60).ISO8601Format())
                } redeem: { _ in throw EnvironmentAuthError.approvalPending }
                XCTFail("Expected the host to require approval")
            } catch EnvironmentAuthError.approvalPending {}
        }
        try await waitForApproval(session: "first", after: 0)
        try await waitForApproval(session: "first", after: 10)
        XCTAssertEqual(minted, 1)
        try await waitForApproval(session: "second", after: 20)
        XCTAssertEqual(minted, 2)
        try await waitForApproval(session: "second", after: 81)
        XCTAssertEqual(minted, 3)
    }

    func testHostApprovalChecksThePublicKeyAndBindsTheRequestCode() {
        // Pinned against packages/shared/src/hostRequest.ts, which the CLI uses.
        func host(_ key: String) -> ConnectHostRequest {
            ConnectHostRequest(requestId: "hr_aaaaaaaaaaaaaaaa", status: "pending", environmentId: "mac",
                               environmentPublicKey: "-----BEGIN PUBLIC KEY-----\\n\(key)\\n-----END PUBLIC KEY-----",
                               hostKeyThumbprint: "oekVYFTgT6yJmunydRMs3Ael28TqLCrTof_G4NJTaB8",
                               reported: .init(hostName: "Mac", platform: "darwin", arch: "arm64", version: "1"),
                               observed: nil, managedTunnelsEnabled: false, createdAt: "", expiresAt: "")
        }
        let key = "MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE="
        XCTAssertEqual(host(key).verificationCode, "364M-ZTD5")
        XCTAssertNil(host(key.replacingOccurrences(of: "ZuE=", with: "ZuA=")).verificationCode)
    }

    func testRejectsInsecureGrantAndMatchesHostApprovalCode() {
        let grant = ConnectRelay.Grant(
            environmentId: "demo", endpoint: .init(httpBaseUrl: URL(string: "http://host.invalid")!),
            credential: "bootstrap", expiresAt: "2021-01-01T00:00:00Z"
        )
        XCTAssertThrowsError(try grant.validate(for: "demo"))
        let other = ConnectRelay.Grant(
            environmentId: "other", endpoint: .init(httpBaseUrl: URL(string: "https://host.invalid")!),
            credential: "bootstrap", expiresAt: "2021-01-01T00:00:00Z"
        )
        XCTAssertThrowsError(try other.validate(for: "demo"))
        XCTAssertEqual(ConnectRelay.verificationCode("AaZz09-_more"), "2UTM-NXYZ")
    }
}

private final class RelayFixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        let authorization = request.value(forHTTPHeaderField: "Authorization")
        let proof = request.value(forHTTPHeaderField: "DPoP")
        let response: String
        switch url.path {
        case "/v1/environments":
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(authorization, "Bearer session")
            XCTAssertNil(proof)
            response = #"{"environments":[{"environmentId":"demo","label":"Computer 10"},{"environmentId":"other","label":"Computer 2"}]}"#
        case "/v1/client/dpop-token":
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/x-www-form-urlencoded")
            XCTAssertNil(authorization)
            XCTAssertEqual(proof, "exchange-proof")
            var form = URLComponents()
            form.percentEncodedQuery = String(decoding: body, as: UTF8.self)
            let fields = Dictionary(uniqueKeysWithValues: (form.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            XCTAssertEqual(fields["subject_token"], "session")
            XCTAssertEqual(fields["grant_type"], "urn:ietf:params:oauth:grant-type:token-exchange")
            XCTAssertEqual(fields["subject_token_type"], "urn:ietf:params:oauth:token-type:jwt")
            XCTAssertEqual(fields["requested_token_type"], "urn:ietf:params:oauth:token-type:access_token")
            XCTAssertEqual(fields["resource"], "https://relay.invalid")
            XCTAssertEqual(fields["client_id"], "t3-mobile")
            XCTAssertEqual(fields["scope"], "environment:connect")
            response = #"{"access_token":"relay","token_type":"DPoP","scope":"environment:connect"}"#
        case "/v1/environments/demo/connect":
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertEqual(authorization, "DPoP relay")
            XCTAssertEqual(proof, "bound-proof")
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: body), ["clientProofKeyThumbprint": "key"])
            response = #"{"environmentId":"demo","credential":"bootstrap","endpoint":{"httpBaseUrl":"https://host.invalid"},"expiresAt":"2099-01-01T00:00:00.123Z"}"#
        default:
            return client!.urlProtocol(self, didFailWithError: URLError(.badURL))
        }
        client?.urlProtocol(
            self, didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!,
            cacheStoragePolicy: .notAllowed
        )
        client?.urlProtocol(self, didLoad: Data(response.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    private var body: Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var bytes = [UInt8](repeating: 0, count: 4096)
        let count = stream.read(&bytes, maxLength: bytes.count)
        return Data(bytes.prefix(max(0, count)))
    }
}
