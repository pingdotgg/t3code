import XCTest

@testable import T3Code

final class GitPatchTests: XCTestCase {
    func testHunkLineNumbersResetAndSourceMarkersStayInTheHunk() throws {
        let patch = """
            diff --git a/deleted b/deleted
            --- a/deleted
            +++ /dev/null
            @@ -20,2 +20,2 @@ example
             same
            ---code
            +++code
            \\ No newline at end of file
            @@ -50,1 +71,2 @@
            +new
             rest
            """
        let file = try XCTUnwrap(GitPatch.parse(patch.replacingOccurrences(of: "\n", with: "\r\n")).first)
        XCTAssertEqual(file.path, "deleted")
        XCTAssertNil(file.previousPath)
        XCTAssertEqual(file.lines.compactMap(\.number), [20, 21, 21, 71, 72])
        XCTAssertEqual(file.lines.compactMap(\.oldNumber), [20, 21, 50])
        XCTAssertEqual(file.lines[2].text, "--code")
        XCTAssertEqual(file.lines[3].text, "++code")
        XCTAssertEqual(file.additions, 2)
        XCTAssertEqual(file.deletions, 1)
    }

    func testQuotedRepositoryPathsRenameAndBinaryChanges() {
        let files = GitPatch.parse(
            #"""
            diff --git "a/caf\303\251.swift" "b/caf\303\251.swift"
            --- "a/caf\303\251.swift"
            +++ "b/caf\303\251.swift"
            @@ -0,0 +1 @@
            +Hello
            diff --git a/old name b/new name
            similarity index 100%
            rename from old name
            rename to new name
            diff --git a/image.png b/image.png
            Binary files a/image.png and b/image.png differ
            """#, folder: "../lib")
        XCTAssertEqual(files.map(\.path), ["../lib/café.swift", "../lib/new name", "../lib/image.png"])
        XCTAssertEqual(files.map(\.previousPath), [nil, "../lib/old name", nil])
        XCTAssertEqual(files.map(\.additions), [1, 0, 0])
    }

    func testReviewAnchorsOnRenamedAndEditedFiles() throws {
        let file = try XCTUnwrap(
            GitPatch.parse(
                """
                diff --git a/old b/new
                --- a/old
                +++ b/new
                @@ -12,2 +17,2 @@
                -before
                +after
                 unchanged
                """, folder: "tools"
            ).first)
        XCTAssertEqual(file.previousPath, "tools/old")
        XCTAssertEqual(file.location(for: file.lines[1]), "tools/old:12 (removed)")
        XCTAssertEqual(file.location(for: file.lines[2]), "tools/new:17")
        XCTAssertNil(file.lines[2].oldNumber)
        XCTAssertEqual(file.lines[3].oldNumber, 13)
        XCTAssertEqual(file.lines[3].number, 18)
    }

    func testOpeningRenamedFileUsesPreviewMergeBaseAndBothExactPaths() throws {
        let file: JSON = ["path": "new name ", "previousPath": " old", "changeType": "rename-changed"]
        let source: JSON = ["kind": "branch-range", "baseRef": "main", "mergeBase": "abc"]
        let request = try XCTUnwrap(GitReviewFile(file: file, source: source, cwd: "/repo")).request
        XCTAssertEqual(
            request,
            [
                "cwd": "/repo", "baseRef": "main", "mergeBase": "abc",
                "file": [
                    "path": "new name ", "previousPath": " old", "sourceKind": "branch-range",
                    "changeType": "rename-changed",
                ],
            ])
    }

    func testRefreshFindsTheSameSideOfAReplacementAfterAnEarlierInsertion() throws {
        let old = try XCTUnwrap(GitPatch.parse("@@ -12 +12 @@\n-before\n+after").first)
        let next = try XCTUnwrap(GitPatch.parse("@@ -12 +12,2 @@\n-before\n+inserted\n+after").first)
        XCTAssertEqual(next.row(matching: old.lines[2], near: 2), 3)
        XCTAssertEqual(next.row(matching: old.lines[1], near: 1), 1)
        let edited = try XCTUnwrap(GitPatch.parse("@@ -12 +12 @@\n-before\n+revised").first)
        XCTAssertEqual(edited.row(matching: old.lines[2], near: 2), 2)
    }

    func testSparseTrackedRepositoryUsesItsRunTurnAndFullCounts() {
        let turns = GitTurn.summaries([
            ["runId": "a", "appRunOrdinal": 8, "status": "missing", "files": []],
            [
                "runId": "a", "appRunOrdinal": .null, "status": "ready", "files": [["additions": 1]],
                "filesTotal": ["count": 10, "additions": 20, "deletions": 4],
            ],
            ["runId": "b", "appRunOrdinal": 3, "status": "missing", "files": []],
            ["runId": "c", "appRunOrdinal": 9, "status": "ready", "files": []],
            ["runId": "d", "appRunOrdinal": 4, "status": "ready",
             "files": [["path": "logo.png", "additions": 0, "deletions": 0]]],
        ])
        XCTAssertEqual(turns.first?.ordinal, 9)
        XCTAssertEqual(turns.filter(\.hasFiles), [
            GitTurn(ordinal: 8, hasFiles: true, additions: 20, deletions: 4),
            GitTurn(ordinal: 4, hasFiles: true),
        ])
    }
}
