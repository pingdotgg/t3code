import UIKit
import XCTest
@testable import T3Code

@MainActor
final class WorkspaceSessionsTests: XCTestCase {
    // UIKit can finish appearance callbacks after layout, even with animations disabled.
    private func display(_ window: UIWindow) async {
        window.layoutIfNeeded()
        await withCheckedContinuation { done in
            DispatchQueue.main.async { done.resume() }
        }
        window.layoutIfNeeded()
    }

    private func host(_ name: String) -> SavedEnvironment {
        SavedEnvironment(id: UUID().uuidString, name: name, baseURL: URL(string: "https://example.invalid")!,
                         isCloud: false, permissions: ["orchestration:read", "orchestration:operate"])
    }

    func testPairRestoresOnTheOuterDisplayAndUnfoldsWithTheSameDraft() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let shortcuts = UIApplication.shared.shortcutItems
        let window = UIWindow(windowScene: scene)
        let container = UIViewController()
        window.rootViewController = container
        let animations = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        window.makeKeyAndVisible()
        let key = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
        let a = host("Studio"), b = host("Laptop")
        let project = Project(id: "project", title: "Orbit")
        let thread = ThreadSummary(id: "same", projectId: project.id, title: "Changes")
        let pair = WorkspacePair(mainMachine: a.id, mainThread: thread.id, sideMachine: b.id, sideThread: thread.id)
        for id in [a.id, b.id] {
            let owner = WorkspaceCache.Owner(id)
            await WorkspaceCache.shared.save(.shell(ShellSnapshot(projects: [project], threads: [thread])), owner: owner)
            await WorkspaceCache.shared.save(.thread(ThreadDetail(thread: thread)), owner: owner)
            SidebarTags(environmentID: id, hidden: []).save()
            addTeardownBlock { try await WorkspaceCache.shared.purge(id) }
        }
        defer {
            window.isHidden = true
            previous?.makeKey()
            UIApplication.shared.shortcutItems = shortcuts
            UIView.setAnimationsEnabled(animations)
            defaults.removePersistentDomain(forName: key)
            for id in [a.id, b.id] {
                SidebarTags.remove(for: id)
                ComposerViewController.removeDrafts(environmentID: id)
                UserDefaults.standard.removeObject(forKey: "openThread/" + id)
            }
        }

        func mount(_ sessions: WorkspaceSessions, compact: Bool) async throws -> WorkspaceController {
            let loaded = expectation(description: "Both machines received their saved conversations")
            sessions.onStatus = { [weak sessions] in
                guard let sessions, sessions.machines.allSatisfy(\.receivedShell) else { return }
                sessions.onStatus = nil
                loaded.fulfill()
            }
            sessions.restore([a, b])
            let root = try XCTUnwrap(sessions.machine(a.id))
            sessions.display(root)
            container.addChild(root)
            root.traitOverrides.horizontalSizeClass = compact ? .compact : .regular
            root.view.frame = CGRect(x: 0, y: 0, width: compact ? 390 : 960, height: 690)
            container.view.addSubview(root.view)
            root.didMove(toParent: container)
            await display(window)
            await fulfillment(of: [loaded], timeout: 3)
            await sessions.restoringPair?.value
            await display(window)
            return root
        }

        let first = WorkspaceSessions(defaults: defaults)
        let root = try await mount(first, compact: false)
        root.showChat(ChatController(workspace: root, project: project, thread: thread), linked: false)
        let other = try XCTUnwrap(first.machine(b.id))
        other.showChat(ChatController(workspace: other, project: project, thread: thread), linked: false)
        other.chat?.insert("Keep the Laptop draft")
        root.visit(b, route: .thread(ThreadDestination(id: thread.id))) { _ in other }
        await display(window)
        XCTAssertEqual(WorkspacePair.load(from: defaults), pair)
        root.willMove(toParent: nil)
        root.view.removeFromSuperview()
        root.removeFromParent()
        first.stop()
        XCTAssertEqual(WorkspacePair.load(from: defaults), pair)

        let second = WorkspaceSessions(defaults: defaults)
        defer {
            window.isHidden = true
            second.stop()
        }
        let restored = try await mount(second, compact: true)
        XCTAssertTrue(restored.isCollapsed)
        let main = try XCTUnwrap(restored.chat)
        XCTAssertEqual(main.threadID, thread.id)
        let button = try XCTUnwrap(restored.switchButton(for: main))
        XCTAssertTrue(main.navigationItem.leftBarButtonItem === button)
        XCTAssertNil(restored.presentedViewController)
        XCTAssertTrue(restored.besideMachine === second.machine(b.id))
        let chat = try XCTUnwrap(restored.besideMachine?.chat)
        XCTAssertEqual(chat.threadID, thread.id)
        XCTAssertEqual(ComposerDrafts.read(chat.draftID).text, "Keep the Laptop draft")
        XCTAssertEqual(WorkspacePair.load(from: defaults), pair)

        let observer = AppearanceObserver()
        observer.attach(to: chat)
        let sheet = expectation(description: "Show the restored second chat")
        observer.onAppear = { sheet.fulfill() }
        restored.showFoldedChat()
        await fulfillment(of: [sheet], timeout: 3)
        observer.onAppear = nil
        XCTAssertNotNil(chat.viewIfLoaded?.window)

        // Unfold before UIKit finishes dismissing the sheet. The same stack
        // must leave its presenter before it joins the split view.
        let column = expectation(description: "Show the same chat after unfolding")
        observer.onAppear = { [weak restored] in
            if restored?.isShowing(.inspector) == true { column.fulfill() }
        }
        UIView.setAnimationsEnabled(true)
        restored.returnFromSecondChat()
        restored.view.frame.size.width = 960
        restored.traitOverrides.horizontalSizeClass = .regular
        restored.view.setNeedsLayout()
        restored.view.layoutIfNeeded()
        await fulfillment(of: [column], timeout: 3)
        UIView.setAnimationsEnabled(false)
        observer.onAppear = nil
        XCTAssertNil(restored.presentedViewController)
        XCTAssertTrue(restored.isShowing(.inspector))
        XCTAssertTrue(restored.chat === main)
        XCTAssertTrue(restored.besideMachine?.chat === chat)
        XCTAssertNil(restored.switchButton(for: main))
        second.onActivate = { _, _ in XCTFail("Changing the visible list must keep the paired workspace active") }
        second.select(a.id, combined: false) { workspace in
            XCTAssertTrue(workspace === restored)
            XCTAssertNil(workspace.inbox)
        }
        XCTAssertNil(restored.inbox)
        second.select(a.id, combined: true)
        XCTAssertNotNil(restored.inbox)
        XCTAssertTrue(restored.besideMachine?.chat === chat)
        XCTAssertEqual(WorkspacePair.load(from: defaults), pair)
        restored.closeInspector()
        await display(window)
        XCTAssertNil(WorkspacePair.load(from: defaults))

        let local = ThreadSummary(id: "another", projectId: project.id, title: "Local")
        restored.showChat(ChatController(workspace: restored, project: project, thread: local), linked: true)
        await display(window)
        XCTAssertEqual(WorkspacePair.load(from: defaults),
                       WorkspacePair(mainMachine: a.id, mainThread: thread.id, sideMachine: a.id, sideThread: local.id))
        restored.closeInspector()
        XCTAssertNil(WorkspacePair.load(from: defaults))
    }

    func testExplicitNavigationAndDisablingEitherMachineCancelPendingPair() throws {
        let key = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
        defer { defaults.removePersistentDomain(forName: key) }
        let a = host("Studio"), b = host("Laptop")
        let pair = WorkspacePair(mainMachine: a.id, mainThread: "one", sideMachine: b.id, sideThread: "two")
        for id in [a.id, b.id] {
            WorkspacePair.save(pair, in: defaults)
            let sessions = WorkspaceSessions(defaults: defaults)
            sessions.restore([a, b])
            sessions.setEnabled(id, false)
            XCTAssertNil(WorkspacePair.load(from: defaults))
            XCTAssertNil(sessions.machine(id))
            sessions.setEnabled(id, true)
            sessions.stop()
        }
        WorkspacePair.save(pair, in: defaults)
        let sessions = WorkspaceSessions(defaults: defaults)
        sessions.restore([a, b])
        sessions.machine(a.id)?.skipRestoration()
        XCTAssertNil(WorkspacePair.load(from: defaults))
        sessions.stop()
    }

    func testMissingSettledThreadUsesLiveLookupAndWaitsWhenOffline() async throws {
        let old = ThreadSummary(id: "older", projectId: "project", title: "Earlier work", isSettled: true)
        var snapshot = ShellSnapshot(hasOlderSettled: true)
        var lookedUp: [String] = []
        func lookup(_ id: String) async throws -> ThreadSummary {
            lookedUp.append(id)
            return old
        }
        let live = try await WorkspaceSessions.savedThread(old.id, in: snapshot, connected: true, lookup: lookup)
        XCTAssertEqual(live, old)
        let offline = try await WorkspaceSessions.savedThread(old.id, in: snapshot, connected: false, lookup: lookup)
        XCTAssertNil(offline)
        snapshot.isCached = true
        let cached = try await WorkspaceSessions.savedThread(old.id, in: snapshot, connected: true, lookup: lookup)
        XCTAssertNil(cached)
        XCTAssertEqual(lookedUp, [old.id])
    }

    func testOnlyDisablingOrRemovingAMachineClosesItsSession() async throws {
        let key = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
        defer { defaults.removePersistentDomain(forName: key) }
        let sessions = WorkspaceSessions(defaults: defaults)
        defer { sessions.stop() }
        let a = host("Studio"), b = host("Laptop")
        sessions.restore([a, b])
        let first = try XCTUnwrap(sessions.machine(a.id))
        let second = try XCTUnwrap(sessions.machine(b.id))
        sessions.display(first)
        sessions.display(second)
        sessions.restore([b, a])
        XCTAssertTrue(sessions.machine(a.id) === first)
        XCTAssertTrue(sessions.machine(b.id) === second)
        XCTAssertTrue(sessions.preferred === second)
        let updates = await first.rpc.statusUpdates(connect: false)
        sessions.setEnabled(a.id, false)
        let closed = await updates.first { $0 == .closed }
        XCTAssertEqual(closed, .closed)
        XCTAssertNil(sessions.machine(a.id))
        XCTAssertTrue(sessions.machine(b.id) === second)
        XCTAssertNil(second.inbox)
        let restored = WorkspaceSessions(defaults: defaults)
        defer { restored.stop() }
        restored.restore([a, b])
        XCTAssertEqual(restored.machines.map(\.environment.id), [b.id])
        restored.setEnabled(a.id, true)
        XCTAssertEqual(restored.machines.count, 2)
        restored.restore([a])
        XCTAssertNil(restored.machine(b.id))
    }

    func testReauthorizingDropsOldRowsAndForgettingInvalidatesAnOpenDraft() throws {
        let key = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
        let sessions = WorkspaceSessions(defaults: defaults)
        defer { sessions.stop(); defaults.removePersistentDomain(forName: key) }
        let a = host("Studio"), b = host("Laptop")
        sessions.restore([a, b])
        let first = try XCTUnwrap(sessions.machine(a.id))
        sessions.display(first)
        let original = try XCTUnwrap(first.inbox)
        sessions.save(b, reconnect: true)
        XCTAssertNotNil(first.inbox)
        XCTAssertFalse(first.inbox === original)
        let composer = ComposerViewController()
        let id = a.id + "/new/project"
        composer.configure(draftID: id, rpc: first.rpc, baseURL: a.baseURL)
        XCTAssertTrue(ComposerViewController.openDraftIDs.contains(id))
        ComposerViewController.removeDrafts(environmentID: a.id)
        XCTAssertFalse(ComposerViewController.openDraftIDs.contains(id))
    }

    func testCombinedSidebarMovesBetweenLiveDraftsAndBack() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let animated = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        let key = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: key))
        let sessions = WorkspaceSessions(defaults: defaults)
        let a = host("Studio"), b = host("Laptop")
        defer {
            window.isHidden = true
            sessions.stop()
            previous?.makeKey()
            UIView.setAnimationsEnabled(animated)
            defaults.removePersistentDomain(forName: key)
            for id in [a.id, b.id] { ComposerViewController.removeDrafts(environmentID: id) }
        }
        sessions.restore([a, b])
        sessions.onActivate = { [weak sessions] target, done in
            sessions?.display(target)
            if window.rootViewController !== target { window.rootViewController = target }
            done()
        }
        sessions.select(a.id)
        window.makeKeyAndVisible()
        await display(window)
        let first = try XCTUnwrap(sessions.active)
        let inbox = try XCTUnwrap(first.inbox)
        let project = Project(id: "same", title: "Orbit")
        first.newThread(project, text: "Draft on Studio")
        let draft = try XCTUnwrap(first.chat)
        await display(window)
        sessions.select(b.id)
        await display(window)
        let second = try XCTUnwrap(sessions.active)
        XCTAssertTrue(second.inbox === inbox)
        XCTAssertNil(first.inbox)
        second.newThread(project, text: "Draft on Laptop")
        await display(window)
        sessions.select(a.id)
        await display(window)
        XCTAssertTrue(first.inbox === inbox)
        XCTAssertTrue(first.chat === draft)
        XCTAssertEqual(ComposerDrafts.read(a.id + "/new/same").text, "Draft on Studio")
        XCTAssertEqual(ComposerDrafts.read(b.id + "/new/same").text, "Draft on Laptop")
        XCTAssertTrue(first.view.window === window)
        XCTAssertTrue(first.view.bounds.size == window.bounds.size)
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let evidence = XCTAttachment(image: image)
        evidence.name = "Combined workspace on " + (ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"] ?? UIDevice.current.model)
        evidence.lifetime = .keepAlways
        add(evidence)
        sessions.select(a.id, combined: false)
        await display(window)
        XCTAssertNil(first.inbox)
        XCTAssertTrue(first.chat === draft)
        sessions.showAll()
        await display(window)
        XCTAssertTrue(first.inbox === inbox)
    }
}
