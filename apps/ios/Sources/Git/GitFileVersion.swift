import UIKit

// Both sides come from the same commit and its verified first parent.
// Keep them out of the live editor, even if a draft exists at the same path.
struct GitFileVersion: Sendable {
    let parent: Bool
    let sha: String
    let path: String
    private let request: JSON
    private let call: GitReviewViewController.Call

    var title: String {
        parent ? String(localized: "Open parent version") : String(localized: "Open committed file")
    }

    func matches(_ file: GitPatch) -> Bool {
        request["newPath"].string?.utf8.elementsEqual(file.path.utf8) == true
    }

    static func versions(_ file: GitReviewFile, commit: String, call: @escaping GitReviewViewController.Call) -> [Self] {
        guard file.request["commitSha"].string == commit, let base = file.parentSHA,
              let change = file.request["file"]["changeType"].string else { return [] }
        let oldPath = file.previousPath ?? file.path
        let input: JSON = [
            "cwd": file.request["cwd"], "sourceKind": "commit", "changeType": .string(change),
            "baseRef": .string(base), "headRef": .string(commit),
            "oldPath": .string(oldPath), "newPath": .string(file.path),
        ]
        var versions: [Self] = []
        if change != "deleted" {
            versions.append(Self(parent: false, sha: commit, path: file.path, request: input, call: call))
        }
        if change != "new" {
            versions.append(Self(parent: true, sha: base, path: oldPath, request: input, call: call))
        }
        return versions
    }

    @MainActor func reader(at line: Int?) -> GitDiffViewController {
        let page = GitDiffViewController(title: (path as NSString).lastPathComponent) {
            let result = try await call("review.getDiffFileContents", request)
            try Task.checkCancellation()
            guard let text = result[parent ? "oldContents" : "newContents"].string else {
                throw RPCError(String(localized: "Couldn’t load file"))
            }
            var rows = text.split(maxSplits: 128_001, omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" }
            if rows.count > 1, rows.last?.isEmpty == true { rows.removeLast() }
            guard rows.count <= 128_000 else { throw RPCError(String(localized: "File too large to preview.")) }
            var file = GitPatch(path: path)
            file.isSource = true
            file.lines = rows.enumerated().map { index, body in
                .init(kind: .context, text: body, oldPosition: index + 1, newPosition: index + 1)
            }
            file.keepLongLines(in: text[...])
            return [file]
        }
        page.revisionLabel = String(sha.prefix(8)) + " · " + String(localized: "Read only")
        if let line, line > 0 { page.initialRow = { _ in line - 1 } }
        return page
    }
}
