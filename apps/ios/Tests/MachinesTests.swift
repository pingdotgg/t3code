import UIKit
import XCTest
@testable import T3Code

final class MachinesTests: XCTestCase {
    @MainActor
    func testCustomThreadRowsLoadInAVisibleInbox() async throws {
        var layout = ThreadRowLayout()
        let index = try XCTUnwrap(layout.lines[3].firstIndex(of: .machine))
        layout.move(from: 3, at: index, to: 2, at: 0)
        let project = Project(id: "p", title: "RouteKit")
        let thread = ThreadSummary(id: "t", projectId: project.id, title: "Check the route", branch: "sample", updatedAt: Date())
        let inbox = await MachineInbox.build(machine: machine("m"), shell: .init(projects: [project], threads: [thread]),
                                             tags: .init(environmentID: "m", hidden: []), matches: [],
                                             filter: .init(grouping: .project, rowLayout: layout))
        let label = try XCTUnwrap(inbox.entries.first?.label)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        defer { window.isHidden = true }
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let table = UITableView(frame: CGRect(x: 0, y: 0, width: 402, height: 874))
        window.rootViewController?.view.addSubview(table)
        table.estimatedRowHeight = 60
        let source = UITableViewDiffableDataSource<Int, Int>(tableView: table) { _, _, _ in
            let cell = SidebarCell(style: .default, reuseIdentifier: nil)
            cell.show(label)
            return cell
        }
        var snapshot = NSDiffableDataSourceSnapshot<Int, Int>()
        snapshot.appendSections([0])
        snapshot.appendItems([1])
        await source.applySnapshotUsingReloadData(snapshot)
        table.layoutIfNeeded()
        let cell = try XCTUnwrap(table.cellForRow(at: IndexPath(row: 0, section: 0)))
        XCTAssertLessThan(cell.bounds.height, table.bounds.height)
    }

    @MainActor
    func testSearchFitsTheHeaderWhenTheColumnGetsItsWidthAfterLoading() throws {
        let list = MachinesViewController()
        let header = try XCTUnwrap(list.tableView.tableHeaderView)
        let field = try XCTUnwrap(header.subviews.first { $0.accessibilityIdentifier == "machines.search" })
        for width: CGFloat in [0, 390, 700, 320] {
            header.frame.size.width = width
            guard width > 0 else { continue }
            header.layoutIfNeeded()
            XCTAssertTrue(header.bounds.contains(field.frame))
            XCTAssertGreaterThan(field.bounds.width, width / 2)
        }
    }

    private func machine(_ id: String, port: Int = 4100, readable: Bool = true) -> SavedEnvironment {
        SavedEnvironment(id: id, name: "Mac", baseURL: URL(string: "http://localhost:\(port)")!,
                         isCloud: false, permissions: readable ? ["orchestration:read"] : [])
    }

    func testSameThreadAndMachineNamesStayDistinctAcrossServers() async throws {
        let machines = [machine("a"), machine("b", port: 4200)]
        var slices: [MachineInbox] = []
        for machine in machines {
            let name = MachineInbox.name(machine, among: machines)
            let thread = ThreadSummary(id: "same", projectId: "p", title: "Build",
                                       isRunning: true, needsAttention: machine.id == "a")
            let result = await MachineInbox.build(machine: machine, shell: ShellSnapshot(threads: [thread]),
                                                  tags: SidebarTags(environmentID: machine.id, hidden: []),
                                                  matches: [], name: name)
            slices.append(result)
        }
        let groups = await MachineInbox.grouped(slices)
        let attention = try XCTUnwrap(groups[.attention]?.first)
        let working = try XCTUnwrap(groups[.working]?.first)
        XCTAssertNotEqual(attention.id, working.id)
        XCTAssertTrue(attention.label.detail.hasPrefix("localhost:4100"))
        XCTAssertTrue(working.label.detail.hasPrefix("localhost:4200"))

        let both = await MachineInbox.Display().replacing(with: slices)
        let remaining = await both.next.replacing(with: [slices[1]])
        XCTAssertTrue(remaining.moved)
        XCTAssertEqual(remaining.next.entries, [working.id: working])
        XCTAssertNil(remaining.next.sections[.attention])
    }

    func testMatchingProjectsOnTwoMachinesKeepSeparateThreadLists() async {
        let project = Project(id: "p", title: "App")
        let thread = ThreadSummary(id: "t", projectId: project.id, title: "Build")
        let shell = ShellSnapshot(projects: [project], threads: [thread])
        let machines = [machine("a"), machine("b", port: 4200)]
        var inboxes: [MachineInbox] = []
        for host in machines {
            inboxes.append(await MachineInbox.build(machine: host, shell: shell,
                tags: SidebarTags(environmentID: host.id, hidden: []), matches: []))
        }
        let display = await MachineInbox.Display().replacing(with: inboxes).next
        for host in machines {
            let group = MachineInbox.Section.project(machine: host.id, id: project.id)
            XCTAssertEqual(display.sections[group], [.init(machine: host.id, thread: thread.id)])
        }
        let renamed = Project(id: project.id, title: "Renamed")
        let busy = ThreadSummary(id: thread.id, projectId: project.id, title: "Build", isRunning: true)
        let updated = await MachineInbox.build(machine: machines[0], shell: .init(projects: [renamed], threads: [busy]),
            tags: SidebarTags(environmentID: "a", hidden: []), matches: [])
        let next = await display.replacing(with: [updated, inboxes[1]]).next
        let original = MachineInbox.Section.project(machine: "a", id: project.id)
        XCTAssertEqual(next.projects[original]?.title, renamed.title)
        XCTAssertEqual(next.sections[.working], [.init(machine: "a", thread: thread.id)])
        XCTAssertEqual(next.order.filter { next.projects[$0] != nil }, display.order.filter { display.projects[$0] != nil })
    }

    func testMovingConnectHostsKeepDistinctNamesAndDirectHostsKeepTheirAddress() {
        func cloud(_ id: String, _ host: String) -> SavedEnvironment {
            SavedEnvironment(id: id, name: "Mac", baseURL: URL(string: "https://" + host)!,
                             isCloud: true, permissions: [])
        }
        let direct = machine("desk")
        let first = cloud("environment-a-0001", "first.invalid")
        let second = cloud("environment-b-0001", "first.invalid")
        let machines = [first, second, direct]
        let names = machines.map { MachineInbox.name($0, among: machines) }
        XCTAssertNotEqual(names[0], names[1])
        XCTAssertEqual(names[2], direct.address)
        let moved = [direct, second, cloud(first.id, "new.invalid")]
        XCTAssertEqual(names, moved.reversed().map { MachineInbox.name($0, among: moved) })
    }

    func testPinsRemainTogetherWhileRunningOrUnreadAndRequestsStillTakePriority() async {
        let threads = [
            ThreadSummary(id: "busy", projectId: "p", title: "Working", isRunning: true, isPinned: true,
                          raw: ["pinOrderKey": "z"]),
            ThreadSummary(id: "new", projectId: "p", title: "Unread", isUnread: true, isPinned: true,
                          raw: ["pinOrderKey": "a"]),
            ThreadSummary(id: "help", projectId: "p", title: "Question", needsAttention: true, isPinned: true)
        ]
        let inbox = await MachineInbox.build(machine: machine("a"), shell: ShellSnapshot(threads: threads),
                                             tags: SidebarTags(environmentID: "a", hidden: []), matches: [])
        let groups = await MachineInbox.grouped([inbox])
        XCTAssertEqual(groups[.attention]?.map(\.id.thread), ["help"])
        XCTAssertEqual(groups[.pinned]?.map(\.id.thread), ["new", "busy"])
        XCTAssertEqual(groups[.pinned]?.map(\.label.state), [.unread, .working])
    }

    func testSavedPreviewsRequireReadAccessKnownTagsAndSavedMessages() async {
        let shell = ShellSnapshot(projects: [Project(id: "p", title: "App"), Project(id: "empty", title: "Empty")], threads: [
            ThreadSummary(id: "allowed", projectId: "p", title: "Saved", raw: ["tags": []]),
            ThreadSummary(id: "hidden", projectId: "p", title: "Hidden", raw: ["tags": ["quiet"]]),
            ThreadSummary(id: "unknown", projectId: "p", title: "Old cache"),
            ThreadSummary(id: "empty", projectId: "p", title: "No preview", raw: ["tags": []])
        ], isCached: true, cachedThreadIDs: ["allowed", "hidden", "unknown"])
        let tags = SidebarTags(environmentID: "a", hidden: ["quiet"])
        let result = await MachineInbox.build(machine: machine("a"), shell: shell, tags: tags, matches: [])
        XCTAssertEqual(result.entries.map(\.id.thread), ["allowed"])
        XCTAssertEqual(result.entries.first?.section, .project(machine: "a", id: "p"))
        let display = await MachineInbox.Display().replacing(with: [result]).next
        XCTAssertEqual(display.sections[.project(machine: "a", id: "empty")], [])
        XCTAssertTrue(display.projects[.project(machine: "a", id: "p")]?.offline == true)
        let denied = await MachineInbox.build(machine: machine("a", readable: false), shell: shell, tags: tags, matches: [])
        XCTAssertTrue(denied.entries.isEmpty)
        let unknown = await MachineInbox.build(machine: machine("a"), shell: shell, tags: SidebarTags(environmentID: "a"),
                                               matches: [])
        XCTAssertTrue(unknown.entries.isEmpty)
    }

    @MainActor
    func testEvictedReplyIsStillOpenableAndSearchableOnlyWhenVisible() async throws {
        let id = UUID().uuidString
        let host = SavedEnvironment(id: id, name: "Desk", baseURL: URL(string: "https://example.invalid")!,
                                    isCloud: true, permissions: ["orchestration:read", "orchestration:operate"])
        let shell = ShellSnapshot(projects: [Project(id: "p", title: "App")], threads: [
            ThreadSummary(id: "visible", projectId: "p", title: "Question", needsAttention: true, raw: ["tags": []]),
            ThreadSummary(id: "hidden", projectId: "p", title: "Private", raw: ["tags": ["quiet"]]),
            ThreadSummary(id: "unknown", projectId: "p", title: "Old cache"),
            ThreadSummary(id: "nested", projectId: "p", title: "Child", raw: ["tags": [], "lineage": ["sideChat": true]])
        ], isCached: true)
        let key = id + "/thread/visible"
        for thread in ["visible", "hidden", "unknown", "nested", "missing"] {
            ComposerDrafts.save(.init(text: "Needle"), for: id + "/thread/" + thread)
        }
        let workspace = WorkspaceController(environment: host)
        defer { workspace.stop(); ComposerDrafts.remove(environmentID: id); SidebarTags.remove(for: id) }
        let sidebar = workspace.sidebar
        sidebar.display(shell)
        XCTAssertTrue(MachineCompose.Source.current(workspace).drafts.isEmpty)
        sidebar.hiddenTags = ["quiet"]

        let inbox = await MachineInbox.build(machine: host, shell: shell, tags: sidebar.tagVisibility,
                                             matches: [], drafts: sidebar.drafts, filter: .init(query: "Needle", grouping: .project))
        XCTAssertTrue(inbox.drafts.isEmpty)
        XCTAssertEqual(inbox.entries.map(\.id.thread), ["visible"])
        let reply = try XCTUnwrap(inbox.entries.first)
        XCTAssertEqual(reply.label.state, .attention)
        XCTAssertTrue(reply.label.hasDraft)
        XCTAssertNil(reply.query)
        XCTAssertEqual(MachineCompose.Source.current(workspace).drafts.compactMap(\.target), [.draft(key)])
        XCTAssertTrue(sidebar.canOpenCachedThread("visible", in: shell))
        XCTAssertFalse(sidebar.canOpenCachedThread("hidden", in: shell))

        ComposerDrafts.save(.init(freshContext: true), for: key)
        ComposerDrafts.persist()
        XCTAssertFalse(sidebar.canOpenCachedThread("visible", in: shell))
        XCTAssertTrue(MachineCompose.Source.current(workspace).drafts.isEmpty)
    }

    func testSearchPassesFindTargetOnlyForMessageHitsAndHonorsLiveTags() async {
        let title = ThreadSummary(id: "title", projectId: "p", title: "Needle")
        let privateRow = ThreadSummary(id: "private", projectId: "p", title: "Needle", raw: ["tags": ["quiet"]])
        var body = ThreadSummary(id: "body", projectId: "p", title: "Older thread", isSettled: true)
        body.searchSnippet = "Needle"
        body.searchMessageID = "message"
        let stale = ThreadSummary(id: "private", projectId: "p", title: "Needle")
        let result = await MachineInbox.build(machine: machine("a"), shell: ShellSnapshot(threads: [title, privateRow]),
                                              tags: SidebarTags(environmentID: "a", hidden: ["quiet"]),
                                              matches: [stale, body], filter: .init(query: "needle", grouping: .project))
        XCTAssertEqual(Set(result.entries.map(\.id.thread)), ["body", "title"])
        XCTAssertNil(result.entries.first { $0.id.thread == "title" }?.query)
        XCTAssertEqual(result.entries.first { $0.id.thread == "body" }?.query, "needle")
        XCTAssertEqual(result.entries.first { $0.id.thread == "body" }?.messageID, "message")
    }
}
