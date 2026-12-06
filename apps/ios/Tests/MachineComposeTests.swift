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
        let key = "checkout/0/same"
        let sections = hosts.map { host in
            let slot = host == hosts[0] ? nil : key
            let draft = SidebarDraft(id: host.id + "/" + (slot ?? "new/same"), projectID: "same", key: slot, title: "Keep")
            let source = MachineCompose.Source(machine: host, projects: [project], scratchRoot: nil, unavailable: nil, drafts: [draft])
            return MachineCompose.Section(source, among: hosts)
        }
        let hits = sections.compactMap { $0.matching(["laptop", "orbit"]) }
        XCTAssertEqual(hits.map(\.machine.id), [hosts[1].id])
        XCTAssertEqual(hits.first?.rows.compactMap(\.target), [.draft("same", key: key), .project("same")])
        XCTAssertEqual(sections[0].matching(["keep"])?.rows.compactMap(\.target), [.draft("same", key: nil)])
    }

    @MainActor
    func testScratchAppearsOnceAndOfflineMachinesOnlyOfferLocalDrafts() {
        let host = SavedEnvironment(id: UUID().uuidString, name: "Desk", baseURL: URL(string: "https://example.invalid")!,
                                    isCloud: true, permissions: ["orchestration:read", "orchestration:operate"])
        let projects = [Project(id: "temp", title: "Scratch", workspaceRoot: "/scratch"),
                        Project(id: "old", title: "Old", raw: ["archivedAt": "yesterday"])]
        func targets(_ unavailable: String?) -> [MachineCompose.Target] {
            let draft = SidebarDraft(id: host.id + "/new/temp", projectID: "temp", key: nil, title: "Keep")
            let source = MachineCompose.Source(machine: host, projects: projects, scratchRoot: "/scratch",
                                               unavailable: unavailable, drafts: [draft])
            return MachineCompose.Section(source, among: [host]).rows.compactMap(\.target)
        }
        XCTAssertEqual(targets(nil), [.draft("temp", key: nil), .scratch, .add])
        XCTAssertEqual(targets("Offline"), [.draft("temp", key: nil)])
    }
}
