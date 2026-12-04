import XCTest
@testable import T3Code

final class ConnectTests: XCTestCase {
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
