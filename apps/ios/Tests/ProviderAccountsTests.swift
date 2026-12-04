import XCTest
@testable import T3Code

final class ProviderAccountsTests: XCTestCase {
    private var config: JSON {
        [
            "providers": [
                ["instanceId": "team", "driver": "acpRegistry", "enabled": true, "installed": true, "auth": ["status": "unknown"]],
                ["instanceId": "claudeAgent", "driver": "claudeAgent"],
                ["instanceId": "claudeAgent_work", "driver": "claudeAgent"]
            ],
            "settings": ["providerInstances": [
                "claudeAgent_work": [
                    "driver": "claudeAgent", "enabled": false, "displayName": "Work",
                    "config": ["homePath": "~/old", "binaryPath": "/opt/claude"],
                    "environment": [["name": "CUSTOM", "value": "", "valueRedacted": true]]
                ]
            ]]
        ]
    }

    func testClaudeMutationsReserveIDsAndPreserveHiddenOptions() throws {
        let preferences = ServerPreferences(permissions: ["providers:manage"], config: config)
        XCTAssertEqual(preferences.saveClaude(nil, name: " Work ", folder: " ~/work "), [
            "patch": [:], "providerInstanceMutation": [
                "operation": "create", "instanceId": "claudeAgent_work_2",
                "instance": ["driver": "claudeAgent", "enabled": true, "displayName": "Work", "config": ["homePath": "~/work"]]
            ]
        ])
        XCTAssertEqual(preferences.saveClaude(nil, name: "仕事", folder: "~/other")?["providerInstanceMutation"]["instanceId"], "claudeAgent_2")
        XCTAssertNil(preferences.saveClaude(nil, name: "Work", folder: " "))
        let edit = try XCTUnwrap(preferences.saveClaude("claudeAgent_work", name: "", folder: ""))
        XCTAssertEqual(edit["providerInstanceMutation"]["instance"], [
            "driver": "claudeAgent", "enabled": false, "config": ["binaryPath": "/opt/claude"],
            "environment": [["name": "CUSTOM", "value": "", "valueRedacted": true]]
        ])
        XCTAssertNil(preferences.removeClaude("claudeAgent"))
        XCTAssertEqual(preferences.removeClaude("claudeAgent_work")?["providerInstanceMutation"],
                       ["operation": "remove", "instanceId": "claudeAgent_work"])
    }

    func testManagementRequiresProviderPermissionAndRespectsDriverAndInstancePolicy() {
        let reader = ServerPreferences(permissions: ["settings:write"], config: config)
        XCTAssertNil(reader.signInProvider("team"))
        XCTAssertFalse(reader.canAddClaude)
        XCTAssertNil(reader.removeClaude("claudeAgent_work"))
        var managed = config
        managed["managedPolicy"] = [
            "limits": ["providers": ["allowedDrivers": ["claudeAgent"]]],
            "lockedSettings": ["providerInstances.claudeAgent_work.config.homePath"]
        ]
        let restricted = ServerPreferences(permissions: ["providers:manage"], config: managed)
        XCTAssertNil(restricted.signInProvider("team"))
        XCTAssertNil(restricted.saveClaude("claudeAgent_work", name: "Team", folder: "~/new"))
        XCTAssertNil(restricted.removeClaude("claudeAgent_work"))
        XCTAssertNotNil(restricted.saveClaude("claudeAgent", name: "", folder: ""))
        managed["managedPolicy"]["limits"]["providers"]["allowedDrivers"] = ["acpRegistry"]
        XCTAssertFalse(ServerPreferences(permissions: ["providers:manage"], config: managed).canAddClaude)
    }

    func testRegistryWaitsForDiscoveryAndDoesNotOfferUnsupportedActions() throws {
        let preferences = ServerPreferences(permissions: ["providers:manage"], config: config)
        var provider = try XCTUnwrap(preferences.signInProvider("team"))
        XCTAssertFalse(ProviderSignIn(provider: provider, state: ["phase": "idle"]).canStart)
        let external = ProviderSignIn(provider: provider, state: ["phase": "idle", "methods": []])
        XCTAssertTrue(external.external)
        XCTAssertFalse(external.canStart)
        let ready: JSON = ["phase": "idle", "methods": [["id": "login"]]]
        XCTAssertTrue(ProviderSignIn(provider: provider, state: ready).canStart)
        provider["auth"]["canLogout"] = false
        let signedIn = ProviderSignIn(provider: provider, state: ["phase": "succeeded"])
        XCTAssertTrue(signedIn.signedIn)
        XCTAssertFalse(signedIn.canLogout)
    }

    func testTerminalOutputKeepsTheFormButAnotherPromptCannotReceiveItsReply() throws {
        let provider: JSON = ["instanceId": "team"]
        var state: JSON = ["phase": "waiting", "flowId": "first", "interaction": ["type": "terminal", "id": "question"]]
        let form = try XCTUnwrap(ProviderSignIn(provider: provider, state: state).form)
        state["interaction"]["output"] = "More output"
        let updated = ProviderSignIn(provider: provider, state: state)
        XCTAssertEqual(updated.submission(form, values: ["input": "yes"])?.input, [
            "instanceId": "team", "flowId": "first", "interactionId": "question",
            "response": ["type": "terminal", "data": "yes\r"]
        ])
        XCTAssertNil(updated.submission(form, values: ["input": String(repeating: "x", count: 4096)]))
        state["interaction"]["id"] = "next"
        XCTAssertNil(ProviderSignIn(provider: provider, state: state).submission(form, values: [:]))
        state["interaction"]["id"] = "question"
        state["flowId"] = "second"
        XCTAssertNil(ProviderSignIn(provider: provider, state: state).submission(form, values: [:]))
        state["flowId"] = .null
        XCTAssertNil(ProviderSignIn(provider: provider, state: state).form)
    }

    func testOnlyAdvertisedBrowserCallbacksAndCredentialFieldsAreSubmitted() throws {
        let provider: JSON = ["instanceId": "team"]
        var state: JSON = ["phase": "waiting", "flowId": "first", "authorizationUrl": "https://example.com"]
        let legacy = ProviderSignIn(provider: provider, state: state)
        let callback = try XCTUnwrap(legacy.form)
        XCTAssertEqual(legacy.submission(callback, values: ["callback": " http://localhost/done "])?.input,
                       ["instanceId": "team", "flowId": "first", "callbackUrl": "http://localhost/done"])
        state["interaction"] = ["type": "browser", "id": "consent", "requiresConsent": true, "url": "https://example.com"]
        let browser = ProviderSignIn(provider: provider, state: state)
        XCTAssertNil(browser.form)
        XCTAssertEqual(browser.response(["type": "browser", "action": "accept"])?["interactionId"], "consent")
        state["interaction"] = ["type": "deviceCode", "id": "device", "url": "file:///unavailable"]
        XCTAssertNil(ProviderSignIn(provider: provider, state: state).url)
        state["interaction"] = ["type": "credentials", "id": "fields", "fields": [["name": "region", "secret": false]]]
        let fields = ProviderSignIn(provider: provider, state: state)
        let form = try XCTUnwrap(fields.form)
        XCTAssertNil(fields.submission(form, values: ["other": "west"]))
        XCTAssertEqual(fields.submission(form, values: ["region": "west"])?.input["response"],
                       ["type": "credentials", "values": ["region": "west"]])
    }
}
