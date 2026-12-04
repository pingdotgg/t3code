import UIKit
import XCTest
@testable import T3Code

@MainActor
final class WorkspaceSessionsTests: XCTestCase {
    private func host(_ name: String) -> SavedEnvironment {
        SavedEnvironment(id: UUID().uuidString, name: name, baseURL: URL(string: "https://example.invalid")!,
                         isCloud: false, permissions: ["orchestration:read", "orchestration:operate"])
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
            sessions.stop()
            window.isHidden = true
            previous?.makeKey()
            UIView.setAnimationsEnabled(animated)
            defaults.removePersistentDomain(forName: key)
            for id in [a.id, b.id] { ComposerViewController.removeDrafts(environmentID: id) }
        }
        sessions.restore([a, b])
        sessions.onActivate = { [weak sessions] target, done in
            sessions?.display(target)
            window.rootViewController = target
            done()
        }
        sessions.select(a.id)
        window.makeKeyAndVisible()
        let first = try XCTUnwrap(sessions.active)
        let inbox = try XCTUnwrap(first.inbox)
        let project = Project(id: "same", title: "Orbit")
        first.newThread(project, text: "Draft on Studio")
        let draft = try XCTUnwrap(first.chat)
        window.layoutIfNeeded()
        await Task.yield()
        sessions.select(b.id)
        let second = try XCTUnwrap(sessions.active)
        XCTAssertTrue(second.inbox === inbox)
        XCTAssertNil(first.inbox)
        second.newThread(project, text: "Draft on Laptop")
        window.layoutIfNeeded()
        await Task.yield()
        sessions.select(a.id)
        window.layoutIfNeeded()
        await Task.yield()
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
        XCTAssertNil(first.inbox)
        XCTAssertTrue(first.chat === draft)
        sessions.showAll()
        XCTAssertTrue(first.inbox === inbox)
    }
}
