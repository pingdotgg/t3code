import UIKit
import XCTest
@testable import T3Code

final class GitReviewTests: XCTestCase, UINavigationControllerDelegate {
    @MainActor private var didShow: ((UIViewController) -> Void)?

    @MainActor
    func testCommitExcludesTheUncheckedFileFromTheDraft() {
        let paths = ["Examples/Notes/Usage.md", "Examples/main.swift", "Examples2/Usage.md"]
        let files = paths.enumerated().map { GitCommitFile(path: $1, version: String(repeating: String($0), count: 64)) }
        let page = GitCommitViewController(
            destination: "Build Mac · Alpine", branch: "retry-cap", files: files, action: .commit,
            isDefault: false, canCreateBranch: true, draft: nil, submit: { _, _ in })
        page.loadViewIfNeeded()
        let last = IndexPath(row: paths.count, section: 1)
        page.tableView(page.tableView, didSelectRowAt: last)
        XCTAssertEqual(page.draft.filePaths, ["reviewed": [
            ["path": .string(paths[0]), "version": .string(String(repeating: "0", count: 64))],
            ["path": .string(paths[1]), "version": .string(String(repeating: "1", count: 64))],
        ]])
        XCTAssertFalse(page.draft.allFilesListed)
        page.tableView(page.tableView, didSelectRowAt: last)
        XCTAssertEqual(page.draft.files.map(\.path), paths)
        XCTAssertTrue(page.draft.allFilesListed)
    }

    @MainActor
    func navigationController(_ navigationController: UINavigationController, didShow viewController: UIViewController, animated: Bool) {
        didShow?(viewController)
    }

    @MainActor
    private func show<T: UIViewController>(_ type: T.Type, in nav: UINavigationController, action: () -> Void) async throws -> T {
        let shown = expectation(description: "Show \(type)")
        didShow = { [weak self] page in
            guard page is T else { return }
            self?.didShow = nil
            shown.fulfill()
        }
        action()
        await fulfillment(of: [shown], timeout: 3)
        return try XCTUnwrap(nav.topViewController as? T)
    }

    private actor Repository {
        var paths: [String]
        var patch: String? = "@@ -1 +1 @@\n-before\n+first"

        init(_ paths: [String]) { self.paths = paths }
        func edit(_ patch: String?) { self.patch = patch }
        func removeLastFile() { paths.removeLast() }

        func preview(_ input: JSON) throws -> JSON {
            if input["metadataOnly"].bool == true {
                let files: [JSON] = paths.map { ["path": .string($0)] }
                return ["sources": [["kind": "working-tree", "files": .array(files)]]]
            }
            guard let patch else { throw URLError(.notConnectedToInternet) }
            return ["sources": [["kind": "working-tree", "diff": .string(patch)]]]
        }
    }

    @MainActor
    private func withReview(_ repo: Repository, check: (UINavigationController, GitReviewViewController) async throws -> Void) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let animated = UIView.areAnimationsEnabled
        UIView.setAnimationsEnabled(false)
        defer {
            window.isHidden = true
            UIView.setAnimationsEnabled(animated)
        }
        let nav = UINavigationController(rootViewController: UIViewController())
        window.rootViewController = nav
        window.isHidden = false
        let list = GitReviewViewController(call: { _, input in try await repo.preview(input) },
                                           cwd: "/repo", page: .workingTree, title: "Uncommitted", quote: nil)
        nav.delegate = self
        try await check(nav, list)
    }

    @MainActor
    func testEmptyTurnsStayAvailableWithoutCoveringTheWorkingTreeShortcut() throws {
        let environment = SavedEnvironment(id: UUID().uuidString, name: "Laptop",
            baseURL: try XCTUnwrap(URL(string: "https://example.invalid")), isCloud: false,
            permissions: ["filesystem:read"])
        let page = GitViewController(rpc: RPCClient(environmentID: environment.id), environment: environment,
            cwd: "/repo", threadID: "thread", checkpoints: [
                ["runId": "1", "appRunOrdinal": 1, "status": "ready", "files": []],
                ["runId": "2", "appRunOrdinal": 2, "status": "ready", "files": [["path": "logo.png"]]],
                ["runId": "3", "appRunOrdinal": 3, "status": "ready", "files": []],
            ])
        page.loadViewIfNeeded()
        XCTAssertEqual(page.tableView.numberOfRows(inSection: 1), 3)
        page.tableView(page.tableView, didSelectRowAt: IndexPath(row: 2, section: 1))
        XCTAssertEqual(page.tableView.numberOfRows(inSection: 1), 5)
        page.openWorkingTree()
        XCTAssertEqual(page.tableView.numberOfSections, 0)
        XCTAssertNotNil(page.contentUnavailableConfiguration)
    }

    @MainActor
    func testNamedFileOpensDirectlyButNeverSubstitutesTheLastRemainingFile() async throws {
        let repo = Repository(["Rules.swift", "Tests.swift"])
        try await withReview(repo) { nav, list in
            let diff = try await show(GitDiffViewController.self, in: nav) {
                nav.pushViewController(list.workingTreeFile("Tests.swift"), animated: false)
            }
            XCTAssertEqual(diff.title, "Tests.swift")
            XCTAssertEqual(nav.viewControllers.count, 2)
            await diff.task?.value
        }
        await repo.removeLastFile()
        try await withReview(repo) { nav, list in
            let diff = try await show(GitDiffViewController.self, in: nav) {
                nav.pushViewController(list.workingTreeFile("Tests.swift"), animated: false)
            }
            await diff.task?.value
            XCTAssertEqual(diff.title, "Tests.swift")
            XCTAssertEqual(diff.tableView.numberOfSections, 0)
            XCTAssertNotNil(diff.contentUnavailableConfiguration)
        }
    }

    @MainActor
    func testSingleFileReplacesPickerAndReturningReloadsOrClearsThePatch() async throws {
        let repo = Repository(["Rules.swift"])
        try await withReview(repo) { nav, list in
            let diff = try await show(GitDiffViewController.self, in: nav) {
                nav.pushViewController(list, animated: false)
            }
            XCTAssertEqual(nav.viewControllers.count, 2)
            await diff.task?.value
            XCTAssertEqual(diff.tableView.numberOfRows(inSection: 0), 3)

            _ = try await show(UIViewController.self, in: nav) {
                nav.pushViewController(UIViewController(), animated: false)
            }
            await repo.edit("@@ -1 +1,2 @@\n-before\n+second\n+new line")
            _ = try await show(GitDiffViewController.self, in: nav) { nav.popViewController(animated: false) }
            await diff.task?.value
            XCTAssertEqual(diff.tableView.numberOfRows(inSection: 0), 4)

            _ = try await show(UIViewController.self, in: nav) {
                nav.pushViewController(UIViewController(), animated: false)
            }
            await repo.edit(nil)
            _ = try await show(GitDiffViewController.self, in: nav) { nav.popViewController(animated: false) }
            await diff.task?.value
            XCTAssertEqual(diff.tableView.numberOfSections, 0)
            XCTAssertNil(diff.navigationItem.rightBarButtonItem)
            XCTAssertNotNil(diff.contentUnavailableConfiguration)
        }
    }

    @MainActor
    func testBackReturnsToThePickerEvenIfOnlyOneFileRemains() async throws {
        let repo = Repository(["Rules.swift", "Tests.swift"])
        try await withReview(repo) { nav, list in
            _ = try await show(GitReviewViewController.self, in: nav) { nav.pushViewController(list, animated: false) }
            await list.task?.value
            XCTAssertEqual(list.tableView.numberOfRows(inSection: 0), 2)
            let diff = try await show(GitDiffViewController.self, in: nav) {
                list.tableView(list.tableView, didSelectRowAt: IndexPath(row: 1, section: 0))
            }
            await diff.task?.value
            XCTAssertEqual(diff.title, "Tests.swift")
            await repo.removeLastFile()
            _ = try await show(GitReviewViewController.self, in: nav) { nav.popViewController(animated: false) }
            await list.task?.value
            XCTAssertTrue(nav.topViewController === list)
            XCTAssertEqual(list.tableView.numberOfRows(inSection: 0), 1)
        }
    }
}
