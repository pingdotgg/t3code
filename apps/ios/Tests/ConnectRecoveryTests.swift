import XCTest
@testable import T3Code

final class ConnectRecoveryTests: XCTestCase {
    @MainActor
    func testLostApprovalResponseRequiresANewGrantOnlyForTheAffectedMachine() async throws {
        let approvals = ConnectApprovals()
        let now = Date(timeIntervalSince1970: 0)
        var issued = 0
        var attempts: [String] = []

        func connect(_ id: String, failure: Error? = nil) async throws {
            _ = try await approvals.connect(environmentID: id, session: "account", now: now) {
                issued += 1
                return .init(environmentId: id, endpoint: .init(httpBaseUrl: URL(string: "https://\(id).invalid")!),
                             credential: "\(id)-\(issued)", expiresAt: now.addingTimeInterval(60).ISO8601Format())
            } redeem: { grant in
                attempts.append(grant.credential)
                XCTAssertEqual(grant.environmentId, id)
                if let failure { throw failure }
                return SavedEnvironment(id: id, name: id, baseURL: grant.endpoint.httpBaseUrl,
                                        isCloud: true, permissions: [])
            }
        }

        for id in ["studio", "laptop"] {
            do {
                try await connect(id, failure: EnvironmentAuthError.approvalPending)
                XCTFail("Expected device approval")
            } catch EnvironmentAuthError.approvalPending {}
        }

        // Studio may already have spent its grant. Laptop still has an unspent one.
        do {
            try await connect("studio", failure: URLError(.networkConnectionLost))
            XCTFail("Expected the connection to drop")
        } catch let error as URLError where error.code == .networkConnectionLost {}
        try await connect("laptop")
        try await connect("studio")
        XCTAssertEqual(attempts, ["studio-1", "laptop-2", "studio-1", "laptop-2", "studio-3"])
    }
}
