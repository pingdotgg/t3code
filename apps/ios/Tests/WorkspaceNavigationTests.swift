import UIKit
import XCTest
@testable import T3Code

final class WorkspaceNavigationTests: XCTestCase, UINavigationControllerDelegate {
    @MainActor private var didShow: ((UIViewController) -> Void)?

    @MainActor
    func navigationController(_ navigationController: UINavigationController, didShow viewController: UIViewController, animated: Bool) {
        didShow?(viewController)
    }

    // UIKit can update the stack before attaching the previous view, even without animation.
    @MainActor
    private func goBack(in nav: UINavigationController, from current: ChatController, to previous: ChatController) async {
        let shown = expectation(description: "Back finished displaying the previous thread")
        didShow = { if $0 === previous { shown.fulfill() } }
        nav.delegate = self
        defer {
            nav.delegate = nil
            didShow = nil
        }
        XCTAssertTrue(nav.popViewController(animated: false) === current)
        await fulfillment(of: [shown], timeout: 3)
    }

    func testToolbarKeepsChosenOrderAndIgnoresUnknownOrDuplicateActions() {
        let toolbar = WorkspaceToolbar(saved: ["machines", "find", "deleted", "issues", "machines", "usage", "pulls", "schedules"])
        XCTAssertEqual(toolbar.visible, [.machines, .issues, .usage, .pulls])
        XCTAssertTrue(toolbar.remaining.contains(.schedules))
        XCTAssertFalse(toolbar.remaining.contains(.machines))
        XCTAssertEqual(WorkspaceToolbar(saved: []).visible, [])
    }

    func testUnfoldedPortraitFloatsSidebarAndLandscapeAlignsWithDivision() {
        let portrait = WorkspaceGeometry(size: CGSize(width: 744, height: 890), insets: .zero,
                                         hinge: true, division: nil)
        XCTAssertTrue(portrait.overlay)
        let cover = WorkspaceGeometry(size: CGSize(width: 678, height: 466), insets: .zero,
                                      hinge: true, division: nil)
        XCTAssertTrue(cover.overlay)
        XCTAssertFalse(cover.supportsInspectorColumn)
        let landscape = WorkspaceGeometry(size: CGSize(width: 930, height: 744),
            insets: UIEdgeInsets(top: 0, left: 54, bottom: 0, right: 0), hinge: true,
            division: CGRect(x: 462, y: 0, width: 6, height: 744))
        XCTAssertFalse(landscape.overlay)
        XCTAssertEqual(landscape.sidebar, 411)
        XCTAssertEqual(landscape.inspector, 465)
        XCTAssertFalse(landscape.roomForThree)
    }

    func testDuoUsesTheSpaceBetweenTheHingeAndSystemBar() {
        let size = CGSize(width: 951, height: 669)
        let safe = UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 84)
        let book = WorkspaceGeometry(size: size, insets: safe, hinge: true,
            division: CGRect(x: 455, y: 0, width: 40, height: 669))
        XCTAssertEqual(book.inspector, 392)
        let flat = WorkspaceGeometry(size: size, insets: safe, hinge: true, division: nil)
        XCTAssertEqual(flat.inspector, 434)
        XCTAssertGreaterThanOrEqual(flat.sidebar, 320)
    }

    func testColumnClearsOnlyThePartOfTheFoldOutsideItsSafeArea() {
        let column = CGRect(x: 0, y: 0, width: 411, height: 669)
        let fold = CGRect(x: -40, y: 0, width: 80, height: 669)
        XCTAssertEqual(WorkspaceGeometry.columnInsets(bounds: column, safe: .zero, divisions: [fold]).left, 40)
        let safe = UIEdgeInsets(top: 82, left: 40, bottom: 34, right: 0)
        XCTAssertEqual(WorkspaceGeometry.columnInsets(bounds: column, safe: safe, divisions: [fold]), .zero)
        let camera = CGRect(x: 371, y: 620, width: 40, height: 49)
        XCTAssertEqual(WorkspaceGeometry.composerInsets(bounds: column, safe: safe, divisions: [fold],
                                                        occlusions: [camera], controlsHeight: 100).right, 40)
    }

    func testFullWidthChatUsesTheWiderPageOfTheBook() {
        let screen = CGRect(x: 0, y: 0, width: 960, height: 560)
        let safe = UIEdgeInsets(top: 0, left: 8, bottom: 20, right: 72)
        let fold = CGRect(x: 456, y: 0, width: 48, height: 560)
        let extra = WorkspaceGeometry.columnInsets(bounds: screen, safe: safe, divisions: [fold])
        XCTAssertEqual(extra.right + safe.right, 504)
        XCTAssertEqual(extra.left, 0)
    }

    func testOffCenterDivisionMirrorsTheColumnsAndNarrowBottomSpaceLiftsTheComposer() {
        let size = CGSize(width: 910, height: 680)
        let geometry = WorkspaceGeometry(size: size, insets: .zero, hinge: true,
                                         division: CGRect(x: 480, y: 0, width: 10, height: 680), rightToLeft: true)
        XCTAssertEqual(geometry.sidebar, 425)
        XCTAssertEqual(geometry.inspector, 485)
        let bar = CGRect(x: 145, y: 620, width: 100, height: 60)
        let extra = WorkspaceGeometry.composerInsets(bounds: CGRect(x: 0, y: 0, width: 390, height: 680),
                                                     safe: .zero, divisions: [], occlusions: [bar], controlsHeight: 100)
        XCTAssertEqual(extra, UIEdgeInsets(top: 0, left: 0, bottom: 60, right: 0))
    }

    func testWideWindowFitsInspectorAndSidebar() {
        let geometry = WorkspaceGeometry(size: CGSize(width: 1366, height: 1024), insets: .zero,
                                         hinge: false, division: nil)
        XCTAssertTrue(geometry.roomForThree)
        XCTAssertFalse(geometry.overlay)
    }

    func testInspectorLeavesRoomForChatBesideTheSystemBar() {
        let size = CGSize(width: 820, height: 669)
        let insets = UIEdgeInsets(top: 0, left: 80, bottom: 0, right: 0)
        let fold = CGRect(x: 375, y: 0, width: 20, height: 669)
        let geometry = WorkspaceGeometry(size: size, insets: insets, hinge: true, division: fold)
        XCTAssertFalse(geometry.overlay)
        XCTAssertFalse(geometry.supportsInspectorColumn)
        let mirrored = WorkspaceGeometry(size: size, insets: UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 80),
                                         hinge: true, division: fold.offsetBy(dx: 50, dy: 0), rightToLeft: true)
        XCTAssertFalse(mirrored.supportsInspectorColumn)
    }

    func testLaptopFoldMovesOnlyControlsThatWouldCrossIt() {
        let screen = CGRect(x: 0, y: 0, width: 669, height: 951)
        let fold = CGRect(x: -50, y: 451, width: 800, height: 49)
        let camera = CGRect(x: 615, y: 901, width: 54, height: 50)
        func clearance(keyboardTop: CGFloat?, height: CGFloat = 115) -> UIEdgeInsets {
            WorkspaceGeometry.composerInsets(bounds: screen, safe: .zero, divisions: [fold], occlusions: [camera],
                                             controlsHeight: height, keyboardTop: keyboardTop)
        }
        XCTAssertEqual(clearance(keyboardTop: nil), UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 54))
        XCTAssertEqual(clearance(keyboardTop: 640), .zero)
        XCTAssertEqual(clearance(keyboardTop: 615), .zero)
        XCTAssertEqual(clearance(keyboardTop: 640, height: 180), UIEdgeInsets(top: 0, left: 0, bottom: 500, right: 0))
        XCTAssertEqual(clearance(keyboardTop: 480).bottom, 500)
        XCTAssertEqual(clearance(keyboardTop: 440), .zero)
    }

    func testInspectorThresholdUsesWindowWidthBeforeSafeAreaInsets() {
        let insets = UIEdgeInsets(top: 0, left: 76, bottom: 0, right: 0)
        for width: CGFloat in [819, 820] {
            let geometry = WorkspaceGeometry(size: CGSize(width: width, height: 669), insets: insets,
                                             hinge: true, division: nil)
            XCTAssertEqual(geometry.supportsInspectorColumn, width == 820)
        }
    }

    func testFilePositionsAndThreadLinksKeepTheirEnvironment() throws {
        let file = WorkspaceLink(try XCTUnwrap(URL(string: "t3-file:Sources/My%20File.swift:42:2")))
        XCTAssertEqual(file.path, "Sources/My File.swift")
        XCTAssertEqual(file.line, 42)
        let url = try XCTUnwrap(ThreadLinks.hosted(environmentID: "one", threadID: "task:1/child"))
        let link = try XCTUnwrap(ConversationLink(url))
        XCTAssertEqual(link.threadID, "task:1/child")
        XCTAssertEqual(link.environmentID, "one")
    }

    @MainActor
    func testLinkedMachineReturnsToTheSameDraftAndUnwindsCycles() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let previous = scene.keyWindow
        let animated = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        func machine(_ name: String) -> SavedEnvironment {
            SavedEnvironment(id: UUID().uuidString, name: name, baseURL: URL(string: "https://example.invalid")!,
                             isCloud: false, permissions: ["orchestration:read", "orchestration:operate"])
        }
        let first = machine("Desk")
        let second = machine("Laptop")
        let root = WorkspaceController(environment: first)
        defer {
            root.stop()
            window.isHidden = true
            previous?.makeKey()
            UIView.setAnimationsEnabled(animated)
            for id in [first.id, second.id] {
                ComposerViewController.removeDrafts(environmentID: id)
                UserDefaults.standard.removeObject(forKey: "openThread/" + id)
            }
        }
        window.rootViewController = root
        window.makeKeyAndVisible()
        await layout(root)
        root.newThread(Project(id: "project", title: "Orbit"), text: "Keep my draft")
        await layout(root)
        let draft = try XCTUnwrap(root.chat)
        let route = WorkspaceRoute.thread(ThreadDestination(id: "remote", linked: true))
        XCTAssertTrue(route.isLinked)
        XCTAssertFalse(WorkspaceRoute.thread(ThreadDestination(id: "selection")).isLinked)
        XCTAssertFalse(WorkspaceRoute.recent(host: second.id, id: "shortcut").isLinked)
        for returnByLink in [true, false] {
            root.visit(second, route: route, make: WorkspaceController.init(environment:))
            await layout(root)
            let child = try XCTUnwrap(root.openWorkspaces.last)
            XCTAssertTrue(child.parentMachine === root)
            XCTAssertEqual(child.environment.id, second.id)
            XCTAssertEqual(child.sidebar.returnButton?.accessibilityIdentifier, "workspace.return")
            child.newThread(Project(id: "other", title: "Other"))
            await layout(child)
            XCTAssertEqual(child.chat?.navigationItem.leftBarButtonItem?.accessibilityIdentifier, "workspace.return")
            let closed = expectation(description: "The visited conversation leaves the window")
            let observer = AppearanceObserver()
            observer.attach(to: try XCTUnwrap(child.chat))
            observer.onDisappear = { closed.fulfill() }
            if returnByLink {
                child.visit(first, route: .thread(ThreadDestination(id: "parent", linked: true))) { _ in
                    XCTFail("Returning to an open machine must reuse it")
                    return root
                }
            } else {
                child.closeVisit()
            }
            await fulfillment(of: [closed], timeout: 3)
            observer.onDisappear = nil
            await layout(root)
            XCTAssertTrue(root.visibleWorkspace === root)
            XCTAssertTrue(root.chat === draft)
            XCTAssertEqual(ComposerDrafts.read(first.id + "/new/project").text, "Keep my draft")
        }
    }

    @MainActor
    private func withDraft(permissions: Set<String> = ["orchestration:operate"],
                           _ check: (WorkspaceController, UINavigationController, ChatController) async throws -> Void) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = AppearanceObserver()
        window.rootViewController = host
        let previous = scene.keyWindow
        let animations = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        defer {
            window.isHidden = true
            previous?.makeKey()
            UIView.setAnimationsEnabled(animations)
        }
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Layout test",
                                            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")),
                                            isCloud: false, permissions: permissions)
        let workspace = WorkspaceController(environment: environment)
        defer {
            window.endEditing(true)
            workspace.stop()
            ComposerViewController.removeDrafts(environmentID: environment.id)
            UserDefaults.standard.removeObject(forKey: "openThread/" + environment.id)
        }
        host.addChild(workspace)
        workspace.traitOverrides.horizontalSizeClass = .regular
        workspace.view.frame = CGRect(x: 0, y: 0, width: 960, height: 700)
        host.view.addSubview(workspace.view)
        workspace.didMove(toParent: host)
        await host.waitForAppearance(in: self) { window.makeKeyAndVisible() }
        XCTAssertFalse(workspace.isCollapsed)
        workspace.newThread(Project(id: "project", title: "Orbit"))
        await layout(workspace)
        let nav = try XCTUnwrap(workspace.viewController(for: .secondary) as? UINavigationController)
        let chat = try XCTUnwrap(nav.topViewController as? ChatController)
        chat.insert("Keep this draft")
        try await check(workspace, nav, chat)
    }

    @MainActor
    private func layout(_ workspace: WorkspaceController) async {
        workspace.view.layoutIfNeeded()
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
        workspace.view.layoutIfNeeded()
    }

    @MainActor
    private func resize(_ workspace: WorkspaceController, _ size: UIUserInterfaceSizeClass, viewport: CGSize? = nil) async {
        workspace.view.frame = CGRect(origin: .zero, size: viewport ?? CGSize(width: size == .compact ? 390 : 960, height: 700))
        workspace.traitOverrides.horizontalSizeClass = size
        workspace.view.setNeedsLayout()
        await layout(workspace)
        XCTAssertEqual(workspace.isCollapsed, size == .compact)
    }

    @MainActor
    private func fold(_ workspace: WorkspaceController) async {
        // Duo keeps the split regular on the cover, where the tool fills the window.
        await resize(workspace, .regular, viewport: CGSize(width: 466, height: 678))
        XCTAssertFalse(workspace.canShowInspector)
    }

    @MainActor
    func testReplyInsertionReopensTheEditorButRejectsAChangedSelectionOrClosedFile() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        try await withDraft(permissions: ["orchestration:operate", "filesystem:read", "filesystem:write"]) { workspace, _, chat in
            let environment = workspace.environment
            let rpc = RPCClient(environmentID: environment.id)
            await rpc.close()
            let files = WorkspaceFiles(rpc: rpc, environment: environment, cwd: "/project")
            let key = FileEdits.Key(environment: environment.id, cwd: files.cwd, path: "main.swift")
            let original = "keep\r\nnext"
            try await FileEdits.shared.save(.init(original: "", text: original), for: key)
            let file = SourceFileViewController(files: files, path: "main.swift", line: nil, resumeEdit: true)
            let opened = expectation(forNotification: FileRecoveryButton.editorChanged, object: file)
            workspace.showTool(.files, from: chat) { file }
            await fulfillment(of: [opened], timeout: 3)
            let text = try XCTUnwrap(file.view.subviews.compactMap { $0 as? InlineSourceTextView }.first)
            let reply = chat.timeline.scrollView
            text.selectedRange = NSRange(location: 0, length: 0)
            let action = try XCTUnwrap(SourceFileViewController.insertionAction(from: reply) { "one" })
            let button = UIButton(primaryAction: action)
            text.selectedRange = NSRange(location: 0, length: 4)
            button.sendActions(for: .primaryActionTriggered)
            XCTAssertEqual(text.text, original)
            text.selectedRange = NSRange(location: 0, length: 0)
            button.sendActions(for: .primaryActionTriggered)
            XCTAssertEqual(text.text, "one\r\nkeep\r\nnext")
            text.undoManager?.undo()
            XCTAssertEqual(text.text, original)
            await resize(workspace, .compact)
            text.selectedRange = NSRange(location: 0, length: 4)
            workspace.parkTool()
            await layout(workspace)
            XCTAssertNil(text.window)
            let replace = try XCTUnwrap(SourceFileViewController.insertionAction(from: reply) { "two" })
            UIButton(primaryAction: replace).sendActions(for: .primaryActionTriggered)
            await layout(workspace)
            XCTAssertNotNil(text.window)
            XCTAssertEqual(text.text, "two\r\nnext")
            text.undoManager?.undo()
            XCTAssertEqual(text.text, original)
            await resize(workspace, .regular)
            workspace.closeTool(from: chat)
            await layout(workspace)
            text.selectedRange = NSRange(location: 0, length: 0)
            button.sendActions(for: .primaryActionTriggered)
            XCTAssertEqual(text.text, original)
            await file.writing?.value
            try await FileEdits.shared.remove(environment: environment.id)
        }
    }

    @MainActor
    func testResizeKeepsTheSameDraftAndNavigationController() async throws {
        try await withDraft { workspace, nav, chat in
            await resize(workspace, .compact)
            XCTAssertNotNil(chat.viewIfLoaded?.window)
            await resize(workspace, .regular)
            XCTAssertNotNil(chat.viewIfLoaded?.window)
            XCTAssertTrue(workspace.viewController(for: .secondary) === nav)
            XCTAssertTrue(nav.topViewController === chat)
            XCTAssertEqual(ComposerDrafts.read(workspace.environment.id + "/new/project").text, "Keep this draft")

            await resize(workspace, .compact)
            workspace.show(.primary)
            await layout(workspace)
            await resize(workspace, .regular)
            XCTAssertFalse(nav.topViewController is ChatController)
        }
    }

    @MainActor
    func testFoldWhileWritingInChatKeepsTheDraftAndRestoresTheFileOnUnfold() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        try await withDraft { workspace, _, chat in
            let file = UIViewController()
            workspace.showTool(.files) { file }
            await layout(workspace)
            let nav = try XCTUnwrap(file.navigationController)
            let editor = UIViewController()
            nav.pushViewController(editor, animated: false)
            chat.composer.focus()
            await layout(workspace)
            XCTAssertTrue(chat.composer.hasFocus)
            chat.insert("!")
            // The hinge can dismiss the keyboard before the window gets smaller.
            chat.view.window?.endEditing(true)
            await fold(workspace)
            XCTAssertNotNil(chat.viewIfLoaded?.window)
            XCTAssertNil(editor.viewIfLoaded?.window)
            await resize(workspace, .regular)
            XCTAssertTrue(workspace.chat === chat)
            XCTAssertNotNil(editor.viewIfLoaded?.window)
            XCTAssertTrue(nav.topViewController === editor)
            XCTAssertEqual(ComposerDrafts.read(chat.draftID).text, "Keep this draft!")
        }
    }

    @MainActor
    func testChangingCheckoutCannotResumeThePreviousFile() async throws {
        try await withDraft { workspace, _, chat in
            let file = UIViewController()
            workspace.showTool(.files) { file }
            await layout(workspace)
            chat.insert("!")
            await fold(workspace)
            XCTAssertEqual(workspace.hiddenTool, .files)

            chat.selectedWorkspace = ["type": "existing_worktree", "worktreePath": "/other"]
            XCTAssertNil(workspace.hiddenTool)
            await resize(workspace, .regular)
            XCTAssertNil(file.viewIfLoaded?.window)
            XCTAssertEqual(chat.cwd, "/other")
        }
    }

    @MainActor
    func testReturningToAThreadKeepsItsToolsOnlyInTheSameCheckout() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        try await withDraft { workspace, _, draft in
            @MainActor func select(_ id: String, path: String = "/project") -> ChatController {
                var thread = ThreadSummary(id: id, projectId: draft.project.id, title: id)
                thread.worktreePath = path
                let chat = ChatController(workspace: workspace, project: draft.project, thread: thread)
                workspace.showChat(chat, linked: false)
                return chat
            }
            let first = select("one")
            let editor = UIViewController()
            workspace.showTool(.files) { UIViewController() }
            let tools = try XCTUnwrap(first.threadTools)
            tools.pushViewController(editor, animated: false)
            await layout(workspace)
            workspace.showTool(.files) { UIViewController() }
            _ = select("two")
            workspace.showTool(.changes) { UIViewController() }
            _ = select("three")
            await layout(workspace)
            XCTAssertNil(editor.viewIfLoaded?.window)
            XCTAssertNil(tools.activeSource)
            let returned = select("one")
            await layout(workspace)
            XCTAssertTrue(returned.threadTools === tools)
            XCTAssertTrue(tools.activeSource === returned)
            XCTAssertNotNil(editor.viewIfLoaded?.window)
            _ = select("two")
            let moved = select("one", path: "/other")
            await layout(workspace)
            XCTAssertNil(moved.threadTools)
            XCTAssertNil(editor.viewIfLoaded?.window)

            workspace.newThread(draft.project)
            let unsent = try XCTUnwrap(workspace.chat)
            workspace.showTool(.files) { UIViewController() }
            let draftTools = try XCTUnwrap(unsent.threadTools)
            let another = ChatController(workspace: workspace, project: draft.project, thread: nil)
            another.newDraftKey = "checkout/0/" + draft.project.id
            workspace.showChat(another, linked: false)
            XCTAssertNil(another.threadTools)
            workspace.newThread(draft.project)
            XCTAssertTrue(workspace.chat?.threadTools === draftTools)
        }
    }

    @MainActor
    func testWideLinkedThreadsShareOneStackAndKeepSeparateDrafts() async throws {
        try await withDraft { workspace, nav, draft in
            @MainActor func page(_ id: String) -> ChatController {
                ChatController(workspace: workspace, project: draft.project,
                               thread: ThreadSummary(id: id, projectId: draft.project.id, title: id))
            }
            let parent = page("parent")
            let child = page("child")
            let nested = page("nested")
            workspace.showChat(parent, linked: false)
            await layout(workspace)
            parent.insert("Parent text")
            workspace.showChat(child, linked: true)
            await layout(workspace)
            XCTAssertTrue(workspace.chat === child)
            XCTAssertNil(parent.viewIfLoaded?.window)
            XCTAssertNotNil(child.viewIfLoaded?.window)
            child.insert("Child text")
            let prefix = workspace.environment.id + "/thread/"
            XCTAssertEqual(ComposerDrafts.read(prefix + "parent").text, "Parent text")
            XCTAssertEqual(ComposerDrafts.read(prefix + "child").text, "Child text")
            XCTAssertEqual(UserDefaults.standard.string(forKey: "openThread/" + workspace.environment.id), "child")
            workspace.showChat(nested, linked: true)
            await layout(workspace)
            XCTAssertEqual(nav.viewControllers, [parent, child, nested])
            XCTAssertTrue(workspace.hasReplacement(for: page("child")))
            XCTAssertFalse(workspace.hasReplacement(for: child))
            child.setConnectionMessage("Stale connection")
            await goBack(in: nav, from: nested, to: child)
            XCTAssertEqual(child.connectionMessage, workspace.connectionMessage)
            XCTAssertTrue(workspace.chat === child)
        }
    }

    @MainActor
    func testImportRevealsTheComposerUnderANarrowFile() async throws {
        try await withDraft { workspace, _, chat in
            await resize(workspace, .compact)
            let file = UIViewController()
            workspace.showTool(.files, from: chat) { file }
            await layout(workspace)
            XCTAssertNotNil(file.viewIfLoaded?.window)
            XCTAssertNil(chat.viewIfLoaded?.window)
            workspace.revealImport(chat)
            await layout(workspace)
            XCTAssertNil(file.viewIfLoaded?.window)
            XCTAssertNotNil(chat.viewIfLoaded?.window)
            XCTAssertTrue(chat.composer.hasFocus)
        }
    }

    @MainActor
    func testInspectorKeepsTheOpenFileAcrossRegularWidthRotations() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        try await withDraft { workspace, _, chat in
            let portrait = CGSize(width: 669, height: 951)
            let landscape = CGSize(width: 951, height: 669)
            await resize(workspace, .regular, viewport: portrait)
            XCTAssertFalse(workspace.canShowInspector)
            let files = UIViewController()
            workspace.showTool(.files) { files }
            await layout(workspace)
            let nav = try XCTUnwrap(files.navigationController)
            XCTAssertNil(chat.viewIfLoaded?.window)
            let file = AppearanceObserver()
            nav.pushViewController(file, animated: false)
            await layout(workspace)
            file.onDisappear = { XCTFail("A resize must keep the file attached") }
            await resize(workspace, .regular, viewport: landscape)
            XCTAssertTrue(workspace.canShowInspector)
            XCTAssertNotNil(chat.viewIfLoaded?.window)
            XCTAssertEqual(nav.viewControllers, [files, file])
            XCTAssertFalse(workspace.isShowing(.primary))

            await resize(workspace, .regular, viewport: portrait)
            XCTAssertNil(chat.viewIfLoaded?.window)
            file.onDisappear = nil
            XCTAssertEqual(nav.viewControllers, [files, file])
            XCTAssertNotNil(file.viewIfLoaded?.window)
            // Close during the return to landscape.
            workspace.view.frame.size = landscape
            workspace.view.layoutIfNeeded()
            await withCheckedContinuation { continuation in
                workspace.closeInspector { continuation.resume() }
            }
            await resize(workspace, .regular, viewport: landscape)
            XCTAssertNil(workspace.presentedViewController)
            XCTAssertFalse(workspace.hasInspector)
            XCTAssertTrue(workspace.isShowing(.primary))
            XCTAssertTrue(workspace.chat === chat)
        }
    }

    @MainActor
    func testUnfoldRestoresTheConversationWhileASheetCoversItsTool() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        try await withDraft { workspace, _, first in
            let second = ChatController(workspace: workspace, project: first.project,
                                        thread: ThreadSummary(id: "second", projectId: first.project.id, title: "Second"))
            let observer = AppearanceObserver()
            observer.attach(to: second)
            workspace.showChat(second, linked: true)
            await layout(workspace)
            let file = UIViewController()
            workspace.showTool(.files, from: second) { file }
            await layout(workspace)
            let editor = WorkspaceColumn(rootViewController: UIViewController())
            editor.modalPresentationStyle = .pageSheet
            editor.isModalInPresentation = true
            await withCheckedContinuation { done in
                file.present(editor, animated: false) { done.resume() }
            }
            await fold(workspace)
            let restored = expectation(description: "The chat returns beside the open editor")
            observer.onAppear = { restored.fulfill() }
            await resize(workspace, .regular)
            await fulfillment(of: [restored], timeout: 3)
            observer.onAppear = nil
            XCTAssertTrue(workspace.chat === second)
            XCTAssertNotNil(editor.viewIfLoaded?.window)
            XCTAssertNotNil(second.viewIfLoaded?.window)
            await withCheckedContinuation { done in
                editor.dismiss(animated: false) { done.resume() }
            }
            await layout(workspace)
            XCTAssertNotNil(file.viewIfLoaded?.window)
            workspace.closeTool(from: second)
            await layout(workspace)
            XCTAssertNil(first.viewIfLoaded?.window)
            XCTAssertNotNil(second.viewIfLoaded?.window)
        }
    }

    @MainActor
    func testFoldWhileSettingsCoverTheInspector() async throws {
        guard #available(iOS 26, *) else { throw XCTSkip("Inspector columns require iOS 26.") }
        try await withDraft { workspace, _, _ in
            let tool = AppearanceObserver()
            await tool.waitForAppearance(in: self) { workspace.showInspector(tool) }
            let nav = try XCTUnwrap(tool.navigationController)
            let settings = AppearanceObserver()
            await settings.waitForAppearance(in: self) { tool.present(settings, animated: false) }
            await fold(workspace)
            XCTAssertNotNil(settings.viewIfLoaded?.window)
            XCTAssertTrue(tool.navigationController === nav)
            await resize(workspace, .regular)
            XCTAssertNotNil(settings.viewIfLoaded?.window)
            await withCheckedContinuation { done in
                settings.dismiss(animated: false) { done.resume() }
            }
            await layout(workspace)
            XCTAssertNil(workspace.presentedViewController)
            XCTAssertTrue(tool.navigationController === nav)
            XCTAssertNotNil(tool.viewIfLoaded?.window)
            XCTAssertFalse(workspace.isShowing(.primary))
            workspace.closeInspector()
            await layout(workspace)
            XCTAssertTrue(workspace.isShowing(.primary))
        }
    }

    @MainActor
    func testBackAfterUnfoldingRestoresTheParentAndSelection() async throws {
        try await withDraft { workspace, nav, chat in
            let id = workspace.environment.id
            await resize(workspace, .compact)
            let linked = ChatController(workspace: workspace, project: chat.project,
                thread: ThreadSummary(id: "linked", projectId: chat.project.id, title: "Side chat"))
            workspace.showChat(linked, linked: true)
            await layout(workspace)
            XCTAssertTrue(workspace.chat === linked)
            XCTAssertEqual(UserDefaults.standard.string(forKey: "openThread/" + id), "linked")
            let sidebar = AppearanceObserver()
            sidebar.attach(to: workspace.sidebar)
            var appearances = 0
            sidebar.onAppear = { appearances += 1 }
            await resize(workspace, .regular)
            XCTAssertEqual(appearances, 1)
            XCTAssertTrue(workspace.chat === linked)
            XCTAssertNotNil(linked.viewIfLoaded?.window)
            await goBack(in: nav, from: linked, to: chat)
            XCTAssertTrue(workspace.chat === chat)
            XCTAssertNotNil(chat.viewIfLoaded?.window)
            XCTAssertNil(UserDefaults.standard.string(forKey: "openThread/" + id))
            XCTAssertEqual(ComposerDrafts.read(id + "/new/project").text, "Keep this draft")
        }
    }
}
