import XCTest
@testable import T3Code

final class ProjectsTests: XCTestCase {
    func testBrowseKeepsTheHostRootAndPartialNameSeparate() throws {
        let home = try XCTUnwrap(HostFolder(#""~/Source/Projects/T3 Co""#))
        XCTAssertEqual(home.directory, "~/Source/Projects/")
        XCTAssertEqual(home.filter, "T3 Co")
        XCTAssertEqual(home.parent, "~/Source/Projects/")
        XCTAssertEqual(HostFolder(home.directory)?.parent, "~/Source/")
        XCTAssertNil(HostFolder("/")?.parent)
        XCTAssertNil(HostFolder("../relative"))
        XCTAssertNil(HostFolder("file:///tmp"))
    }

    func testWindowsPathsUseHostRulesEvenOnIPhone() {
        XCTAssertEqual(HostFolder(#"D:\Code\App"#)?.comparablePath, HostFolder("d:/code/app/")?.comparablePath)
        XCTAssertEqual(HostFolder(#"D:\Code\"#)?.parent, "D:/")
        XCTAssertNil(HostFolder("D:")?.parent)
        XCTAssertNil(HostFolder(#"\\host\share\"#)?.parent)
        XCTAssertNotEqual(HostFolder("/Code")?.comparablePath, HostFolder("/code")?.comparablePath)
    }

    func testFolderFilterPrefersPrefixesAndPreservesTheOriginalHostPath() throws {
        let entries = ["My Café", "Cafe\u{301}", ".cafe"].compactMap { name in
            HostFolder.Entry(json: ["name": .string(name), "fullPath": .string("/home/" + name)])
        }
        let matches = try XCTUnwrap(HostFolder("~/café")).matches(in: entries)
        XCTAssertEqual(matches.map(\.name), ["Cafe\u{301}", "My Café"])
        XCTAssertEqual(matches.first?.path.utf8.count, "/home/Cafe\u{301}".utf8.count)
        XCTAssertEqual(HostFolder("~/.")?.matches(in: entries).map(\.name), [".cafe"])
    }

    func testCloneDestinationComesFromTheRepositoryName() {
        XCTAssertEqual(CloneSource("owner/repo")?.remote, "https://github.com/owner/repo")
        XCTAssertEqual(CloneSource("git@example.org:team/tools.git")?.name, "tools")
        XCTAssertEqual(CloneSource("https://example.org/team/tools.git?ref=main")?.name, "tools")
        XCTAssertNil(CloneSource("https://example.org"))
        XCTAssertNil(CloneSource("team/.."))
    }

    func testLookupKeepsTheProvidersRemoteAndOffersEachUsableURLOnce() {
        let https = "https://git.example/team/subgroup/tools.git"
        let ssh = "git@git.example:team/subgroup/tools.git"
        XCTAssertEqual(CloneSource.urls(["url": .string(https), "sshUrl": .string(ssh)]), [https, ssh])
        XCTAssertEqual(CloneSource.urls(["url": .string(https), "sshUrl": .string(https)]), [https])
        XCTAssertEqual(CloneSource.urls(["url": "https://git.example", "sshUrl": .string(ssh)]), [ssh])
    }

    func testAStalledOrFailedCloneDoesNotShowOldTransferProgress() throws {
        var snapshot: JSON = [
            "projectId": "app", "destinationPath": "/work/app", "phase": "running",
            "stage": "receiving", "percent": 76
        ]
        XCTAssertTrue(try XCTUnwrap(ProjectClone(snapshot)).status.contains("76%"))
        snapshot["stalled"] = true
        XCTAssertFalse(try XCTUnwrap(ProjectClone(snapshot)).status.contains("76%"))
        snapshot["phase"] = "failed"
        snapshot["error"] = "Host disconnected"
        XCTAssertEqual(ProjectClone(snapshot)?.status, "Host disconnected")
    }

    func testFolderEditsSendOnlyDeltasAndCanBeUndone() {
        var folders = ProjectFolders(tracked: [
            ["name": "Inside", "path": "/app/inside", "discovered": true],
            ["name": "Old", "path": "/old", "state": "missing"]
        ], scanned: [
            ["name": "Child", "path": "/app/child", "source": "child"],
            ["name": "Alias", "path": "/old", "source": "code-workspace"],
            ["name": "API", "path": "/api", "source": "code-workspace"]
        ])
        XCTAssertEqual(folders.items.map(\.name), ["Inside", "Old", "API"])
        XCTAssertTrue(folders.changes.isEmpty)
        folders.toggle(0)
        folders.toggle(1)
        folders.toggle(2)
        XCTAssertTrue(folders.items[0].selected)
        XCTAssertEqual(folders.changes, [
            "untrackFolders": ["/old"], "trackFolders": [["name": "API", "path": "/api"]]
        ])
        folders.toggle(1)
        folders.toggle(2)
        XCTAssertTrue(folders.changes.isEmpty)
    }

    func testAddingAHostPathReusesAnExistingFolderWithoutChangingItsName() {
        var folders = ProjectFolders(tracked: [["name": "Backend", "path": "D:\\Code\\API"]])
        folders.toggle(0)
        XCTAssertTrue(folders.include(path: "d:/code/api/"))
        XCTAssertTrue(folders.changes.isEmpty)
        XCTAssertFalse(folders.include(path: "~/app"))
        XCTAssertFalse(folders.include(path: "../app"))
        XCTAssertTrue(folders.include(path: "/other/My Project/"))
        XCTAssertEqual(folders.changes["trackFolders"], [["name": "My Project", "path": "/other/My Project/"]])
    }

    func testOnlySelectedManualFoldersCountTowardTheLimit() {
        var folders = ProjectFolders(tracked: [["name": "Inside", "path": "/app/inside", "discovered": true]])
        for i in 0..<128 { XCTAssertTrue(folders.include(path: "/other/\(i)")) }
        XCTAssertFalse(folders.overLimit)
        XCTAssertTrue(folders.include(path: "/extra"))
        XCTAssertTrue(folders.overLimit)
        folders.toggle(1)
        XCTAssertFalse(folders.overLimit)
    }
}
