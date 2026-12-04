import Foundation

struct ReviewViewedFiles {
    let local: Bool
    let writable: Bool
    private(set) var paths: Set<String>?
    private(set) var truncated = false

    init?(access: ReviewAccess, commit: String?) {
        // A commit has its own checklist. Its paths must never change the whole pull request.
        local = commit != nil
        let store = access.detail["capabilities"]["viewedFiles"]
        guard local || store == "host" || store == "environment" else { return nil }
        writable = local || access.writable
        paths = local ? [] : nil
    }

    mutating func load(_ result: JSON) {
        paths = result["files"].array.map { files in
            Set(files.compactMap { $0["state"] == "viewed" ? $0["path"].string : nil })
        }
        truncated = result["truncated"].bool == true
    }

    func request(item: ReviewItem, path: String, viewed: Bool) -> JSON? {
        guard !local, writable, paths != nil, !path.isEmpty else { return nil }
        var payload = item.reference
        payload["files"] = [["path": .string(path), "viewed": .bool(viewed)]]
        return payload
    }

    mutating func set(_ path: String, viewed: Bool) {
        if viewed { paths?.insert(path) } else { paths?.remove(path) }
    }
}
