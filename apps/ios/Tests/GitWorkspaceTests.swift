import XCTest

@testable import T3Code

final class GitWorkspaceTests: XCTestCase {
    func testOccupiedBranchMovesTheThreadInsteadOfCheckingOutOverAnotherWorktree() {
        let ref: JSON = ["name": "feature", "worktreePath": "/other"]
        XCTAssertEqual(
            GitBranchChoice.existing(ref, cwd: "/root", allowMove: true),
            .move(branch: "feature", path: "/other"))
        XCTAssertNil(GitBranchChoice.existing(ref, cwd: "/root", allowMove: false))
        XCTAssertNil(GitBranchChoice.existing(ref, cwd: "/other", allowMove: true))
        XCTAssertEqual(GitBranchChoice.existing(["name": "free"], cwd: "/root", allowMove: true), .checkout("free"))
    }

    func testReturningToDetachedProjectClearsBothMetadataFields() {
        let command = GitWorkspace(branch: nil, worktreePath: nil).command(threadID: "thread")
        XCTAssertEqual(command.object?["branch"], .some(.null))
        XCTAssertEqual(command.object?["worktreePath"], .some(.null))
    }

    func testWorktreeNeverFallsBackToOriginalTrackedRepository() {
        let project: [JSON] = [["name": "Docs", "path": "/project/docs"], ["name": "API", "path": "/project/api"]]
        let task: JSON = ["repositories": [["name": "API", "worktreePath": "/task/api", "repositoryPath": "/project/api"]]]
        XCTAssertEqual(
            GitRepository.tracked(project, inWorktree: true, taskFolder: task),
            [GitRepository(name: "API", path: "/task/api")])
        XCTAssertTrue(GitRepository.tracked(project, inWorktree: true, taskFolder: .null).isEmpty)
        XCTAssertEqual(
            GitRepository.tracked(project, inWorktree: false, taskFolder: .null).map(\.path),
            ["/project/docs", "/project/api"])
    }

    func testOpeningReviewPreservesNestedRepositoryAndHostPort() throws {
        let url = try XCTUnwrap(URL(string: "https://forge.example:8443/team/subgroup/repo/-/merge_requests/12"))
        let item = try XCTUnwrap(GitRepository.review(["number": 12], url: url, projectID: "p"))
        XCTAssertEqual(item["host"], "forge.example:8443")
        XCTAssertEqual(item["repository"], "team/subgroup/repo")
        XCTAssertEqual(item["provider"], "gitlab")
        XCTAssertNil(GitRepository.review(["number": 11], url: url, projectID: "p"))
    }
}
