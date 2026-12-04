import XCTest
@testable import T3Code

final class LocalSettingsTests: XCTestCase {
    private func environment(_ address: String = "https://example.com/") -> SavedEnvironment {
        SavedEnvironment(id: "one", name: "Mac", baseURL: URL(string: address)!, isCloud: false, permissions: [])
    }

    func testStorageCountsOnlyPreviewFilesAndIncludesUnmatchedEnvironmentsInTotal() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = WorkspaceCache(root: root)
        let folder = root.appending(path: WorkspaceCache.Owner("one").directory)
        let other = root.appending(path: WorkspaceCache.Owner("two").directory)
        for directory in [folder, other] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        try Data(count: 31).write(to: folder.appending(path: "shell"))
        try Data(count: 43).write(to: folder.appending(path: "thread"))
        try Data(count: 29).write(to: other.appending(path: "shell"))
        let usage = LocalPreviewStorage(bytes: try await cache.previewUsage(), saved: [environment()])
        XCTAssertEqual(usage.environments.map { $0.environment.id }, ["one"])
        XCTAssertEqual(usage.environments.map { $0.bytes }, [74])
        XCTAssertEqual(usage.otherBytes, 29)
        XCTAssertEqual(usage.totalBytes, 103)
    }

    func testClearingCancelsPendingPreviewsButKeepsActiveOwnersAndOtherStorage() async throws {
        let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = WorkspaceCache(root: directory.appending(path: "previews"))
        let one = WorkspaceCache.Owner("one")
        let two = WorkspaceCache.Owner("two")
        let shell = ShellSnapshot(projects: [Project(id: "p", title: "Project")])
        for owner in [one, two] {
            await cache.save(.shell(ShellSnapshot()), owner: owner)
            await cache.save(.shell(shell), owner: owner)
        }
        let attachment = directory.appending(path: "draft-attachment")
        try Data([42]).write(to: attachment)

        try await cache.clearPreviews(environmentID: "one")
        await cache.flushPending(one)
        await cache.flushPending(two)
        let cleared = await cache.shell(one)
        let retained = await cache.shell(two)
        XCTAssertNil(cleared)
        XCTAssertEqual(retained?.projects.first?.id, "p")

        await cache.save(.shell(shell), owner: one)
        let updated = await cache.shell(one)
        XCTAssertEqual(updated?.projects.first?.id, "p")

        await cache.save(.shell(ShellSnapshot()), owner: two)
        try await cache.clearPreviews(environmentID: nil)
        await cache.flushPending(two)
        let empty = try await cache.previewUsage()
        XCTAssertTrue(empty.isEmpty)
        XCTAssertEqual(try Data(contentsOf: attachment), Data([42]))
    }

    func testConnectionDetailsExcludeCredentialsAndRawDisconnectReasons() {
        let saved = environment("https://example.com:8443/private?ticket=hidden#hidden")
        XCTAssertEqual(saved.settingsOrigin, "https://example.com:8443/")
        XCTAssertNil(environment("https://user:password@example.com/").settingsOrigin)
        let status = RPCClient.Status.disconnected("hidden", needsAccount: false)
        XCTAssertFalse(status.settingsLabel.contains("hidden"))
    }

    @MainActor
    func testReportOmitsMachineIdentityAndOnlyOffersServerDataForAnAuthorizedConnection() {
        let machine = SavedEnvironment(id: "private-id", name: "private-name",
                                       baseURL: URL(string: "https://private-host.example/?ticket=private-ticket")!,
                                       isCloud: true, permissions: ["orchestration:read"])
        let disconnected = RPCClient.Status.disconnected("private-error", needsAccount: true)
        let report = DeviceReport(environment: machine, status: disconnected, previewBytes: nil)
        XCTAssertTrue(report.text.contains(disconnected.settingsLabel))
        XCTAssertTrue(report.text.contains("T3 Connect"))
        XCTAssertFalse(report.text.contains("private-"))
        XCTAssertFalse(report.canReadServer)
        XCTAssertFalse(DeviceReport(environment: environment(), status: .connected, previewBytes: nil).canReadServer)
        XCTAssertTrue(DeviceReport(environment: machine, status: .connected, previewBytes: nil).canReadServer)
    }

    func testServerReportOnlyUsesNumericResourcesAndHandlesOlderHosts() throws {
        var sample: JSON = [
            "sampledAt": 1_700_000_000_000, "availableMemoryBytes": 1024, "totalMemoryBytes": 2048,
            "cpuUtilization": .null, "command": "private-command", "message": "private-log"
        ]
        let older = try XCTUnwrap(DeviceReport.server(sample))
        XCTAssertFalse(older.contains("private-"))
        XCTAssertFalse(older.contains("CPU"))
        sample["cpuUtilization"] = 0.5
        sample["diskFreeBytes"] = 4096
        let current = try XCTUnwrap(DeviceReport.server(sample))
        XCTAssertTrue(current.contains(0.5.formatted(.percent)))
        XCTAssertTrue(current.contains(ByteCountFormatter.string(fromByteCount: 4096, countStyle: .file)))
        sample["availableMemoryBytes"] = "private-value"
        XCTAssertNil(DeviceReport.server(sample))
    }
}
