import XCTest
@testable import T3Code

final class SettingsTests: XCTestCase {
    func testAccessUpdatesRemoveAnsweredRequestsAndReplaceStateAfterReconnect() {
        var state = DeviceAccess()
        state.apply(["type": "snapshot", "payload": ["pairingLinks": [["id": "a"]], "connectDevices": [["verificationCode": "ABCD-EFGH"]]]])
        state.apply(["type": "pairingLinkUpserted", "payload": ["id": "a", "connectDeviceRequest": ["verificationCode": "1234-5678"]]])
        XCTAssertEqual(state.links.count, 1)
        XCTAssertEqual(state.links.first?["connectDeviceRequest"]["verificationCode"], "1234-5678")
        state.apply(["type": "pairingLinkRemoved", "payload": ["id": "a"]])
        XCTAssertTrue(state.links.isEmpty)
        XCTAssertEqual(state.devices.count, 1)
        state.apply(["type": "snapshot", "payload": ["clientSessions": [["sessionId": "new"]]]])
        XCTAssertTrue(state.devices.isEmpty)
        XCTAssertEqual(state.clients.first?["sessionId"], "new")
    }

    func testUsageCountsCachedInputOnceAndKeepsUnpricedTokensVisible() {
        let usage = TokenUsage(["buckets": [
            ["day": "2026-01-01", "provider": "one", "model": "a", "costUsd": 1.25,
             "totals": ["uncachedInputTokens": 20, "cachedInputTokens": 30, "cacheCreationTokens": 5,
                        "outputTokens": 10, "reasoningTokens": 4]],
            ["day": "2026-01-01", "provider": "two", "model": "a", "costSource": "unpriced",
             "totals": ["outputTokens": 3]]
        ]])
        XCTAssertEqual(usage.total.tokens, 68)
        XCTAssertEqual(usage.total.cost, 1.25)
        XCTAssertTrue(usage.total.unpriced)
        XCTAssertEqual(usage.models.count, 2)
        XCTAssertEqual(usage.days["2026-01-01"]?.tokens, 68)
    }
}
