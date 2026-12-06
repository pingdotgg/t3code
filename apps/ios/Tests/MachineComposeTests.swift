import XCTest
@testable import T3Code

final class MachineComposeTests: XCTestCase {
    @MainActor
    func testSearchScopesDuplicateProjectIDsAndDraftsToTheirMachine() {
        let hosts = ["Desk", "Laptop"].map {
            SavedEnvironment(id: UUID().uuidString, name: $0, baseURL: URL(string: "https://example.invalid")!,
                             isCloud: true, permissions: ["orchestration:read", "orchestration:operate"])
        }
        let project = Project(id: "same", title: "Orbit", workspaceRoot: "/repo")
        let sections = hosts.map { host in
            let key = host == hosts[0] ? "new/same" : "checkout/0/same"
            ComposerDrafts.save(.init(text: "Keep"), for: host.id + "/" + key)
            let workspace = WorkspaceController(environment: host)
            defer { workspace.stop(); ComposerDrafts.remove(environmentID: host.id) }
            workspace.sidebar.display(.init(projects: [project], isCached: true))
            return MachineCompose.Section(.current(workspace), among: hosts)
        }
        let hits = sections.compactMap { $0.matching(["laptop", "orbit"]) }
        XCTAssertEqual(hits.map(\.machine.id), [hosts[1].id])
        XCTAssertEqual(hits.first?.rows.compactMap(\.target), [.draft(hosts[1].id + "/checkout/0/same"), .project("same")])
        XCTAssertEqual(sections[0].matching(["keep"])?.rows.compactMap(\.target), [.draft(hosts[0].id + "/new/same")])
    }

    @MainActor
    func testOfflineComposeKeepsActiveProjectsAndDraftsButCannotCreateScratchOrAddProjects() {
        let host = SavedEnvironment(id: UUID().uuidString, name: "Desk", baseURL: URL(string: "https://example.invalid")!,
                                    isCloud: true, permissions: ["orchestration:read", "orchestration:operate"])
        let projects = [Project(id: "temp", title: "Scratch", workspaceRoot: "/scratch"),
                        Project(id: "active", title: "App"),
                        Project(id: "old", title: "Old", raw: ["archivedAt": "yesterday"])]
        let id = host.id + "/new/temp"
        ComposerDrafts.save(.init(text: "Keep"), for: id)
        let workspace = WorkspaceController(environment: host)
        defer { workspace.stop(); ComposerDrafts.remove(environmentID: host.id); SidebarTags.remove(for: host.id) }
        workspace.sidebar.scratchWorkspaceRoot = "/scratch"
        workspace.sidebar.display(.init(projects: projects, isCached: true))
        func targets() -> [MachineCompose.Target] {
            MachineCompose.Section(.current(workspace), among: [host]).rows.compactMap(\.target)
        }
        XCTAssertEqual(targets(), [.draft(id), .project("active")])
        workspace.sidebar.setOnline(true)
        workspace.sidebar.display(.init(projects: projects))
        XCTAssertEqual(targets(), [.draft(id), .scratch, .add, .project("active")])
    }
}
