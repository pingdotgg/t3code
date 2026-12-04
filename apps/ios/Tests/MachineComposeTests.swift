import XCTest
@testable import T3Code

final class MachineComposeTests: XCTestCase {
    @MainActor
    func testSearchScopesDuplicateProjectIDsAndDraftsToTheirMachine() throws {
        let hosts = ["Desk", "Laptop"].map {
            SavedEnvironment(id: UUID().uuidString, name: $0, baseURL: URL(string: "https://example.invalid")!,
                             isCloud: true, permissions: ["orchestration:operate"])
        }
        defer { for host in hosts { ComposerDrafts.remove(environmentID: host.id) } }
        let project = Project(id: "same", title: "Orbit", workspaceRoot: "/repo")
        let key = "checkout/0/same"
        ComposerDrafts.save(ComposerDraft(text: "Keep ordinary"), for: hosts[0].id + "/new/same")
        ComposerDrafts.save(ComposerDraft(text: "Keep checkout"), for: hosts[1].id + "/" + key)
        let sections = hosts.map { host in
            MachineCompose.Section(.init(machine: host, projects: [project], scratchRoot: nil, unavailable: nil), among: hosts)
        }
        let hits = sections.compactMap { $0.matching(["laptop", "orbit"]) }
        XCTAssertEqual(hits.map(\.machine.id), [hosts[1].id])
        XCTAssertEqual(hits.first?.rows.compactMap(\.target), [.draft("same", key: key), .project("same")])
        XCTAssertEqual(sections[0].matching(["keep"])?.rows.compactMap(\.target), [.draft("same", key: nil)])
    }

    @MainActor
    func testScratchAppearsOnceAndUnavailableMachinesHaveNoTargets() {
        let host = SavedEnvironment(id: UUID().uuidString, name: "Desk", baseURL: URL(string: "https://example.invalid")!,
                                    isCloud: true, permissions: ["orchestration:operate"])
        let projects = [Project(id: "temp", title: "Scratch", workspaceRoot: "/scratch"),
                        Project(id: "old", title: "Old", raw: ["archivedAt": "yesterday"])]
        func targets(_ unavailable: String?) -> [MachineCompose.Target] {
            let source = MachineCompose.Source(machine: host, projects: projects, scratchRoot: "/scratch", unavailable: unavailable)
            return MachineCompose.Section(source, among: [host]).rows.compactMap(\.target)
        }
        XCTAssertEqual(targets(nil), [.scratch, .add])
        XCTAssertTrue(targets("Offline").isEmpty)
    }
}
