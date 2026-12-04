import XCTest
@testable import T3Code

final class SettingsPreferencesTests: XCTestCase {
    private var config: JSON {
        [
            "providers": [
                ["instanceId": "team", "driver": "codex", "models": [["slug": "a"]]],
                ["instanceId": "personal", "driver": "codex"]
            ],
            "settings": ["providerInstances": [
                "team": ["driver": "codex", "displayName": "Team", "config": ["custom": true]],
                "personal": ["driver": "codex"]
            ]]
        ]
    }

    func testUsageConsentUpdatesOnlyTheChosenAccountAndPreservesDriverOptions() throws {
        let settings = ServerPreferences(permissions: ["providers:manage"], config: config)
        let request = try XCTUnwrap(settings.updateProvider("team", .usage(true)))
        XCTAssertEqual(request["patch"], [:])
        XCTAssertEqual(request["providerInstanceMutation"], [
            "operation": "upsert", "instanceId": "team",
            "instance": ["driver": "codex", "displayName": "Team", "config": ["custom": true], "usageAccess": "allowed"]
        ])
        XCTAssertNil(settings.updateProvider("removed", .usage(true)))
        XCTAssertNil(settings.showModel(false, id: "team", model: "a"))
    }

    func testProviderChangesRespectSeparateGrantsAndNestedManagedLocks() {
        let settings = ServerPreferences(permissions: ["settings:write"], config: config)
        XCTAssertNil(settings.updateProvider("team", .enabled(false)))
        XCTAssertEqual(settings.showModel(false, id: "team", model: "a"),
                       ["patch": ["setModelsHidden": [["provider": "team", "model": "a", "hidden": true]]]])
        var managed = config
        managed["managedPolicy"] = ["lockedSettings": ["providerInstances.team.enabled", "providerModelPreferences"]]
        let restricted = ServerPreferences(permissions: ["providers:manage", "settings:write"], config: managed)
        XCTAssertNil(restricted.updateProvider("team", .enabled(true)))
        XCTAssertNotNil(restricted.updateProvider("personal", .enabled(true)))
        XCTAssertNil(restricted.showModel(false, id: "team", model: "a"))
        managed["managedPolicy"]["limits"] = ["providers": ["allowedDrivers": []]]
        XCTAssertNil(ServerPreferences(permissions: ["providers:manage"], config: managed).updateProvider("personal", .enabled(true)))
    }

    func testAccountResetsKeepTheExactCreditShownAtConfirmation() {
        let hub: JSON = ["sourceId": "pool", "accountId": "team"]
        var credits: JSON = [
            "availableCount": 2,
            "options": [["creditId": "weekly", "label": "Weekly", "availableCount": 1]]
        ]
        XCTAssertTrue(UsageReset.choices(credits, target: hub).isEmpty)
        credits["nextCreditId"] = "next"
        XCTAssertEqual(UsageReset.choices(credits, target: hub).first?.input,
                       ["sourceId": "pool", "accountId": "team", "creditId": "next"])
        XCTAssertEqual(UsageReset.choices(credits, target: ["instanceId": "team"]).first?.input,
                       ["instanceId": "team", "creditId": "weekly"])
    }
}
