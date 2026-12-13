import XCTest
@testable import T3Code

final class CommandsTests: XCTestCase {
    func testDiscoverySnapshotsKeepStreamedLimitsAndPressureOnlyOnTheirConnection() {
        var config = ServerConfiguration()
        let first = RPCSubscription(requestID: 9, socketID: 1)
        let second = RPCSubscription(requestID: 9, socketID: 2)
        let snapshot: JSON = ["type": "snapshot", "config": ["providers": []]]
        let warning: JSON = ["type": "hostPressureUpdated", "payload": ["memory": "severe"]]
        let limits: JSON = ["type": "usageLimitSourcesUpdated", "payload": ["sources": [["id": "proxy"]]]]
        XCTAssertTrue(config.apply(snapshot, from: first))
        XCTAssertTrue(config.apply(warning, from: first))
        XCTAssertTrue(config.apply(limits, from: first))
        XCTAssertTrue(config.apply(snapshot, from: first))
        XCTAssertEqual(config.value["usageLimitSources"], limits["payload"]["sources"])
        XCTAssertEqual(config.value["hostPressure"], warning["payload"])

        XCTAssertFalse(config.apply(warning, from: second))
        XCTAssertTrue(config.apply(snapshot, from: second))
        XCTAssertEqual(config.value, snapshot["config"])
    }

    func testAutomaticModelWaitsForACPDiscoveryEvenWithCachedModels() {
        var provider: JSON = [
            "instanceId": "work", "driver": "acpRegistry", "status": "ready",
            "models": [["slug": "default", "isDefault": true], ["slug": "swift"]]
        ]
        func catalog() -> ProviderCatalog { ProviderCatalog(config: ["providers": [provider]]) }
        XCTAssertNil(catalog().defaultSelection)
        XCTAssertEqual(catalog().selection(modelSelection: ["instanceId": "work", "model": "swift"])?.model, "swift")
        provider["nativeSessions"] = ["canList": false, "canLoad": false, "canResume": false]
        provider["models"] = [["slug": "swift"]]
        XCTAssertEqual(catalog().defaultSelection?.model, "swift")
        provider["models"] = [["slug": "default", "isDefault": true]]
        XCTAssertEqual(catalog().defaultSelection?.model, "default")
    }

    func testProjectDefaultsRespectMigrationAndOverrides() {
        let project = Project(id: "p", title: "Project", defaultModelSelection: ["instanceId": "a", "model": "legacy"],
                              raw: ["defaultThreadEnvMode": "worktree"])
        var config: JSON = [
            "providers": [["instanceId": "a", "models": [["slug": "global"], ["slug": "legacy"], ["slug": "project"]]]],
            "settings": ["defaultModelSelection": ["instanceId": "a", "model": "global"]]
        ]
        let legacy = ProviderCatalog(config: config).forProject(project)
        XCTAssertEqual(legacy.defaultSelection?.model, "legacy")
        XCTAssertTrue(legacy.prefersWorktree(for: project))
        config["settings"]["projectSettingsFolded"] = true
        let migrated = ProviderCatalog(config: config).forProject(project)
        XCTAssertEqual(migrated.defaultSelection?.model, "global")
        XCTAssertFalse(migrated.prefersWorktree(for: project))
        config["settings"]["projectSettingsFolded"] = false
        config["settings"]["projectSettingsOverrides"] = ["p": [
            "defaultModelSelection": ["instanceId": "a", "model": "project"], "defaultThreadEnvMode": "local"
        ]]
        let overridden = ProviderCatalog(config: config).forProject(project)
        XCTAssertEqual(overridden.defaultSelection?.model, "project")
        XCTAssertFalse(overridden.prefersWorktree(for: project))
        config["settings"]["providerModelPreferences"] = ["a": ["hiddenModels": ["project"]]]
        let hidden = ProviderCatalog(config: config).forProject(project)
        XCTAssertEqual(hidden.defaultSelection?.model, "global")
        XCTAssertFalse(hidden.matchesConfiguredModel(ChatSelection(instanceId: "a", model: "global")))
    }

    func testCatalogHonorsAccountProjectAndManagedLimits() throws {
        let config: JSON = [
            "managedPolicy": ["limits": ["maxRuntimeMode": "auto"]],
            "settings": [
                "defaultRuntimeMode": "full-access",
                "defaultModelSelection": ["instanceId": "work", "model": "shared"],
                "projectSettingsOverrides": ["personal": [
                    "providerInstances": ["work": ["enabled": false], "home": ["enabled": true]],
                    "defaultModelSelection": ["instanceId": "home", "model": "shared",
                                              "options": ["fast": false, "effort": "high"]]
                ]]
            ],
            "providers": [
                ["instanceId": "work", "models": [["slug": "shared"]]],
                ["instanceId": "home", "enabled": false, "supportedRuntimeModes": ["approval-required", "full-access"],
                 "models": [["slug": "shared", "capabilities": ["optionDescriptors": [
                    ["type": "boolean", "id": "fast", "currentValue": true]
                 ]]]]]
            ]
        ]
        let catalog = ProviderCatalog(config: config)
        XCTAssertEqual(catalog.providers.map(\.id), ["work"])
        XCTAssertEqual(catalog.defaultSelection?.instanceId, "work")
        let personal = catalog.forProject("personal")
        XCTAssertEqual(personal.providers.map(\.id), ["home"])
        XCTAssertEqual(personal.providers.first?.runtimeModes, ["approval-required"])
        XCTAssertEqual(personal.providers.first?.models.first?.options.first?.defaultValue, true)
        let selection = try XCTUnwrap(personal.defaultSelection)
        XCTAssertEqual(selection.runtimeMode, "approval-required")
        XCTAssertEqual(selection.modelSelection, [
            "instanceId": "home", "model": "shared",
            "options": [["id": "effort", "value": "high"], ["id": "fast", "value": false]]
        ])
        let restored = personal.selection(modelSelection: selection.modelSelection)
        XCTAssertEqual(restored, selection)
        let existing = try XCTUnwrap(personal.selection(modelSelection: ["instanceId": "work", "model": "older"]))
        XCTAssertEqual(existing.instanceId, "work")
        XCTAssertEqual(existing.model, "older")
        XCTAssertNotNil(personal.selectionDenial(existing))
        XCTAssertNil(catalog.selectionDenial(existing))
        let restricted = try XCTUnwrap(personal.selection(modelSelection: selection.modelSelection, runtimeMode: "full-access"))
        XCTAssertEqual(restricted.runtimeMode, "full-access")
        XCTAssertNotNil(personal.selectionDenial(restricted))
    }

    func testLaunchKeepsAttachmentAndWorkspaceInOneCommand() {
        let attachment: JSON = ["type": "file", "name": "spec.pdf", "id": "asset", "mimeType": "application/pdf", "sizeBytes": 512]
        let turn = ChatTurn(messageID: "m", text: "", selection: .init(instanceId: "work", model: "large"),
                            attachments: [attachment])
        let catalog = ProviderCatalog(config: ["settings": [
            "defaultThreadEnvMode": "local", "projectSettingsOverrides": ["p": ["defaultThreadEnvMode": "worktree"]]
        ]])
        let project = Project(id: "p", title: "Project")
        XCTAssertTrue(catalog.prefersWorktree(for: project))
        let base = catalog.worktreeBase(project: project, refs: [
            "isRepo": true, "hasPrimaryRemote": true,
            "refs": [["name": "feature", "current": true], ["name": "origin/main", "isDefault": true]]
        ])
        let launch = turn.launch(projectID: "p", threadID: "t", workspace: base, generateTitle: true)
        XCTAssertEqual(launch["workspaceStrategy"], ["type": "worktree", "baseRef": "origin/main", "startFromOrigin": true])
        XCTAssertEqual(launch["title"], "spec.pdf")
        XCTAssertEqual(launch["initialMessage"]["text"], .string(ChatTurn.attachmentPrompt))
        XCTAssertEqual(launch["initialMessage"]["attachments"], [attachment])
        XCTAssertEqual(launch["initialMessage"]["messageId"], launch["commandId"])
    }

    func testDeliveryTargetsTheSelectedRunAndPreservesPlanReference() throws {
        let turn = ChatTurn(messageID: "stable", text: "Follow up", selection: .init(instanceId: "work", model: "large"))
        let queue = turn.dispatch(threadID: "t", delivery: .queue)
        XCTAssertEqual(queue["dispatchMode"], ["type": "queue_after_active"])
        XCTAssertNil(queue.object?["deliveryIntent"])
        let steer = turn.dispatch(threadID: "t", delivery: .steer(runID: "first"))
        XCTAssertNil(steer.object?["deliveryIntent"])
        XCTAssertEqual(steer["dispatchMode"], ["type": "steer_active", "targetRunId": "first", "onlyIfActive": true])
        let thread = ThreadSummary(id: "t", projectId: "p", title: "Plan", runtimeMode: "full-access", interactionMode: "plan")
        let checkout = thread.queueCheckout(in: "/repo")
        let plan = try turn.reply(to: thread, checkout: .guarded(checkout), delivery: .start, planID: "plan")
        XCTAssertNil(plan.object?["deliveryIntent"])
        XCTAssertEqual(plan["queueCheckout"], checkout)
        XCTAssertEqual(plan["dispatchModes"], [
            "expected": ["runtimeMode": "full-access", "interactionMode": "plan"],
            "selected": ["runtimeMode": "approval-required", "interactionMode": "default"]
        ])
        XCTAssertThrowsError(try turn.reply(to: thread, checkout: .legacy(checkout), delivery: .start))
        XCTAssertEqual(plan["sourcePlanRef"], ["threadId": "t", "planId": "plan"])
        XCTAssertEqual(plan["commandId"], "stable")
    }
}
