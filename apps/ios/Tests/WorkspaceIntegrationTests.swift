import UIKit
import XCTest
@testable import T3Code

final class WorkspaceIntegrationTests: XCTestCase {
    @MainActor
    func testHiddenMachineKeepsReceivingChanges() async throws {
        let variables = ProcessInfo.processInfo.environment
        guard let a = variables["T3_IOS_TEST_PAIRING_URL"], let b = variables["T3_IOS_TEST_SECOND_PAIRING_URL"],
              let root = variables["T3_IOS_TEST_PROJECT"], root.hasPrefix("/") else {
            throw XCTSkip("Supply two isolated servers and a temporary project directory.")
        }
        let auth = EnvironmentAuth.shared
        let saved = try await auth.saved()
        try XCTSkipUnless(saved.isEmpty, "Use a simulator with no saved environments.")
        var hosts: [SavedEnvironment] = []
        for link in [a, b] {
            let target = try PairingLink(link)
            guard ["localhost", "127.0.0.1", "[::1]"].contains(target.baseURL.host) else {
                return XCTFail("Use loopback servers.")
            }
            let host = try await auth.pair(link)
            addTeardownBlock { try await auth.remove(host.id) }
            hosts.append(host)
        }
        guard hosts[0].id != hosts[1].id else { return XCTFail("Use distinct environments.") }
        let key = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
        let sessions = WorkspaceSessions(defaults: defaults)
        defer { sessions.stop(); defaults.removePersistentDomain(forName: key) }
        sessions.restore(hosts)
        let finished = expectation(description: "Both background connections receive a new project")
        let check = Task {
            defer { finished.fulfill() }
            for machine in sessions.machines {
                let initial = try await machine.data.shell().first { !$0.isCached }
                XCTAssertNotNil(initial)
            }
            for (index, machine) in sessions.machines.enumerated() {
                sessions.display(machine)
                let updates = await machine.data.shell()
                sessions.display(sessions.machines[1 - index])
                let id = try await machine.commands.createProject(path: root + "/" + UUID().uuidString)
                let changed = try await updates.first { snapshot in
                    !snapshot.isCached && snapshot.projects.contains { $0.id == id }
                }
                XCTAssertNotNil(changed)
                XCTAssertFalse(sessions.active === machine)
                XCTAssertTrue(sessions.machines.allSatisfy(\.connected))
            }
        }
        await fulfillment(of: [finished], timeout: 45)
        check.cancel()
        try await check.value
    }

    func testReplayConversation() async throws {
        let variables = ProcessInfo.processInfo.environment
        guard let link = variables["T3_IOS_TEST_PAIRING_URL"], !link.isEmpty,
              let path = variables["T3_IOS_TEST_PROJECT"], !path.isEmpty else {
            throw XCTSkip("Supply a fresh pairing link and a project directory on an isolated development server.")
        }
        let target = try PairingLink(link)
        guard ["localhost", "127.0.0.1", "[::1]"].contains(target.baseURL.host), path.hasPrefix("/") else {
            return XCTFail("Use a loopback server and an absolute project path.")
        }
        let auth = EnvironmentAuth.shared
        let saved = try await auth.saved()
        try XCTSkipUnless(saved.isEmpty, "Use a simulator with no saved environments.")
        let environment = try await auth.pair(link)
        let rpc = RPCClient(environmentID: environment.id)
        addTeardownBlock {
            await rpc.close()
            try await auth.remove(environment.id)
        }

        let finished = expectation(description: "Discover the Replay multi-turn model")
        let conversation = Task {
            defer { finished.fulfill() }
            let data = WorkspaceData(rpc: rpc, environmentID: environment.id)
            let commands = ChatCommands(rpc: rpc)
            let selection = ChatSelection(instanceId: "devReplay", model: "multi-turn")
            let catalog = try await commands.catalogUpdates().first { catalog in
                catalog.providers.contains { provider in
                    provider.id == selection.instanceId && provider.name == "Replay (dev)" &&
                        provider.models.contains { $0.id == selection.model }
                }
            }
            guard catalog != nil else { return XCTFail("Provider discovery ended before Replay was available.") }

            finished.expectationDescription = "Load the project list"
            var shell = await data.shell().makeAsyncIterator()
            guard let snapshot = try await shell.next() else { return XCTFail("Missing initial sidebar.") }
            let projectID: String
            if let existing = snapshot.projects.first(where: { $0.workspaceRoot == path }) {
                projectID = existing.id
            } else {
                projectID = try await commands.createProject(path: path)
            }

            // Automatic titles use the server's separate text generation provider.
            finished.expectationDescription = "Start a Replay thread"
            let message = DraftMessage(text: "First turn", attachments: [], freshContext: false)
            let pending = PendingSend(threadID: UUID().uuidString, workspace: ["type": "root"], message: message)
            let missing = try await pending.wasAccepted(detail: nil) { try await rpc.call($0, $1) }
            XCTAssertFalse(missing)
            let id = try await commands.launch(projectID: projectID, text: "First turn", selection: selection,
                                               threadID: pending.threadID, messageID: pending.messageID, generateTitle: false)
            var sentFollowUp = false
            var completedBoth = false
            for try await detail in await data.thread(id) {
                let replies = detail.items.filter { $0.kind == .assistant }.map(\.text)
                finished.expectationDescription = "Receive two replies (\(detail.thread.status), \(replies.count) received)"
                if detail.thread.status == "failed" {
                    return XCTFail(detail.items.last(where: { $0.raw["type"] == "error" })?.text ?? "Replay failed.")
                }
                guard detail.thread.status == "completed" else { continue }
                if !sentFollowUp, !replies.isEmpty {
                    XCTAssertEqual(replies, ["first fixture turn complete"])
                    sentFollowUp = true
                    try await commands.send(thread: detail.thread, text: "Follow-up", selection: selection)
                } else if sentFollowUp, replies.count >= 2 {
                    XCTAssertEqual(replies, ["first fixture turn complete", "second fixture turn complete"])
                    XCTAssertEqual(detail.items.filter { $0.kind == .user }.map(\.text), ["First turn", "Follow-up"])
                    finished.expectationDescription = "Fork the first reply without inheriting the second turn"
                    let reply = try XCTUnwrap(detail.items.first { $0.kind == .assistant })
                    let source = try XCTUnwrap(ReplyFork(reply, detail: detail))
                    let forkID = try await commands.fork(threadID: source.threadID, runID: source.runID)
                    let fork = try await data.thread(forkID).first { !$0.isCached }
                    XCTAssertEqual(fork?.items.filter { $0.kind == .user }.map(\.text), ["First turn"])
                    XCTAssertEqual(fork?.items.filter { $0.kind == .assistant }.map(\.text), ["first fixture turn complete"])
                    completedBoth = true
                    break
                }
            }
            guard completedBoth else { return XCTFail("Thread subscription ended before both replies arrived.") }

            finished.expectationDescription = "Reconcile an interrupted send without submitting it again"
            let received = try await pending.wasAccepted(detail: nil) { try await rpc.call($0, $1) }
            XCTAssertTrue(received)

            finished.expectationDescription = "Receive the renamed and pinned thread in the sidebar"
            let title = "Native conversation"
            try await commands.rename(threadID: id, title: title)
            try await commands.setPinned(ThreadSummary(id: id, projectId: projectID, title: title), pinned: true)
            while let update = try await shell.next() {
                guard let row = update.threads.first(where: { $0.id == id && $0.title == title && $0.isPinned }) else {
                    continue
                }
                XCTAssertEqual(row.projectId, projectID)
                XCTAssertTrue(update.projects.contains { $0.id == projectID })
                try await commands.setPinned(row, pinned: false)
                finished.expectationDescription = "Keep the live conversation open across width changes"
                try await self.checkLayout(environment, thread: row)
                return
            }
            XCTFail("Sidebar subscription ended before the rename and pin arrived.")
        }
        await fulfillment(of: [finished], timeout: 90)
        conversation.cancel()
        try await conversation.value
    }

    @MainActor
    private func checkLayout(_ environment: SavedEnvironment, thread: ThreadSummary) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIViewController()
        window.rootViewController = host
        window.isHidden = false
        let workspace = WorkspaceController(environment: environment)
        let animations = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        defer {
            workspace.stop()
            window.isHidden = true
            UIView.setAnimationsEnabled(animations)
        }
        workspace.skipRestoration()
        host.addChild(workspace)
        host.view.addSubview(workspace.view)
        workspace.didMove(toParent: host)
        func resize(_ width: CGFloat, _ size: UIUserInterfaceSizeClass) async {
            workspace.traitOverrides.horizontalSizeClass = size
            workspace.view.frame = CGRect(x: 0, y: 0, width: width, height: 700)
            workspace.view.layoutIfNeeded()
            await withCheckedContinuation { continuation in
                DispatchQueue.main.async { continuation.resume() }
            }
            workspace.view.layoutIfNeeded()
        }
        await resize(960, .regular)
        let shell = try await workspace.data.shell().first { !$0.isCached }
        XCTAssertNotNil(shell)
        await resize(960, .regular)
        workspace.open(thread)
        let detail = try await workspace.data.thread(thread.id).first { !$0.isCached }
        XCTAssertNotNil(detail)
        let chat = try XCTUnwrap(workspace.chat)
        for (width, size) in [(390.0, UIUserInterfaceSizeClass.compact), (960.0, .regular)] {
            await resize(width, size)
            while let rendering = chat.timeline.rendering { await rendering.value }
            XCTAssertTrue(workspace.chat === chat)
            XCTAssertEqual(workspace.isCollapsed, size == .compact)
            XCTAssertNotNil(chat.viewIfLoaded?.window)
            XCTAssertEqual(chat.detail?.items.filter { $0.kind == .assistant }.count, 2)
            let image = UIGraphicsImageRenderer(bounds: workspace.view.bounds).image { _ in
                workspace.view.drawHierarchy(in: workspace.view.bounds, afterScreenUpdates: true)
            }
            let capture = XCTAttachment(image: image)
            capture.name = "Replay-\(Int(width))pt"
            capture.lifetime = .keepAlways
            add(capture)
        }
        guard #available(iOS 26, *) else { return }
        let childID = try await workspace.commands.fork(threadID: thread.id, sideChat: true)
        try await workspace.commands.rename(threadID: childID, title: "Side chat")
        let child = try await workspace.data.lookupThread(childID)
        let opened = try XCTUnwrap(workspace.open(child, linked: true))
        await resize(960, .regular)
        try await workspace.commands.send(thread: child, text: "Check this separately.",
                                          selection: ChatSelection(instanceId: "devReplay", model: "multi-turn"))
        let result = try await workspace.data.thread(childID).first { detail in
            !detail.isCached && (detail.thread.status == "failed" ||
                (detail.thread.status == "completed" && detail.items.contains { $0.kind == .assistant }))
        }
        XCTAssertEqual(result?.thread.status, "completed")
        await resize(960, .regular)
        while let rendering = opened.timeline.rendering { await rendering.value }
        XCTAssertTrue(workspace.chat === chat)
        XCTAssertTrue(workspace.sideChat === opened)
        XCTAssertTrue(opened.detail?.items.contains { $0.kind == .assistant } == true)
        XCTAssertFalse(chat.detail?.items.contains { $0.text == "Check this separately." } == true)
        XCTAssertNotNil(chat.viewIfLoaded?.window)
        XCTAssertNotNil(opened.viewIfLoaded?.window)
        let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let inbox = try SharedInbox(directory: directory)
        let share = try inbox.begin()
        try share.add(text: "What would you change here?")
        let entry = try inbox.entry(share.commit())
        let imported = try await SharedItemsController.importEntry(entry, files: [], directory: directory) { opened }
        workspace.revealImport(imported)
        XCTAssertEqual(try inbox.ids(), [])
        XCTAssertTrue(ComposerDrafts.read(chat.draftID).text.isEmpty)
        opened.view.endEditing(true)
        await resize(960, .regular)
        let image = UIGraphicsImageRenderer(bounds: workspace.view.bounds).image { _ in
            workspace.view.drawHierarchy(in: workspace.view.bounds, afterScreenUpdates: true)
        }
        let capture = XCTAttachment(image: image)
        capture.name = "Replay-side-chat"
        capture.lifetime = .keepAlways
        add(capture)

        // The split can finish resizing before UIKit attaches the chat to its new parent.
        let appearance = AppearanceObserver()
        opened.addChild(appearance)
        appearance.view.frame = .zero
        opened.view.addSubview(appearance.view)
        appearance.didMove(toParent: opened)
        let nav = try XCTUnwrap(opened.navigationController)
        let sheet = expectation(description: "The side chat appears in its sheet")
        appearance.onAppear = { [weak appearance, weak workspace, weak nav] in
            guard let nav, workspace?.presentedViewController === nav else { return }
            appearance?.onAppear = nil
            sheet.fulfill()
        }
        await resize(669, .regular)
        await fulfillment(of: [sheet], timeout: 3)
        XCTAssertFalse(workspace.isCollapsed)
        XCTAssertTrue(workspace.presentedViewController === nav)
        XCTAssertNotNil(opened.viewIfLoaded?.window)
        await resize(390, .compact)
        XCTAssertTrue(workspace.sideChat === opened)
        XCTAssertNotNil(opened.viewIfLoaded?.window)
        let column = expectation(description: "The side chat returns to its column")
        appearance.onAppear = { [weak appearance, weak workspace, weak nav] in
            guard let nav, workspace?.viewController(for: .inspector) === nav else { return }
            appearance?.onAppear = nil
            column.fulfill()
        }
        await resize(960, .regular)
        await fulfillment(of: [column], timeout: 3)
        XCTAssertTrue(workspace.sideChat === opened)
        XCTAssertTrue(workspace.viewController(for: .inspector) === nav)
        XCTAssertNotNil(opened.viewIfLoaded?.window)
        XCTAssertTrue(workspace.chat === chat)
        XCTAssertEqual(ComposerDrafts.read(environment.id + "/thread/" + childID).text, "What would you change here?")
    }
}
