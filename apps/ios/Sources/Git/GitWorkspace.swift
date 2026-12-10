import Foundation

enum GitBranchChoice: Equatable {
    case checkout(String)
    case create(String)
    case worktree(base: String, branch: String)
    case move(branch: String, path: String)
    case projectRoot

    static func existing(_ ref: JSON, cwd: String, allowMove: Bool) -> Self? {
        guard let name = ref["name"].string, ref["current"].bool != true else { return nil }
        guard let path = ref["worktreePath"].string else { return .checkout(name) }
        guard allowMove, path != cwd else { return nil }
        return .move(branch: name, path: path)
    }
}

struct GitWorkspace: Equatable {
    let branch: String?
    let worktreePath: String?

    func command(threadID: String) -> JSON {
        [
            "type": "thread.metadata.update", "threadId": .string(threadID), "commandId": .string(UUID().uuidString),
            "branch": branch.map(JSON.string) ?? .null, "worktreePath": worktreePath.map(JSON.string) ?? .null,
        ]
    }
}

struct GitRepository: Equatable {
    let name: String
    let path: String

    static func tracked(_ folders: [JSON], inWorktree: Bool, taskFolder: JSON) -> [Self] {
        // The project checkout may be dirty. A worktree must show only its own copies.
        let entries = inWorktree ? taskFolder["repositories"].array ?? [] : folders
        let key = inWorktree ? "worktreePath" : "path"
        return entries.compactMap {
            guard let path = $0[key].string, !path.isEmpty else { return nil }
            return Self(name: $0["name"].string ?? path, path: path)
        }
    }

    static func addable(_ folders: [JSON], to taskFolder: JSON) -> [Self] {
        guard let root = taskFolder["projectRoot"].string, let entries = taskFolder["repositories"].array else { return [] }
        var taken = Set(entries.compactMap { $0["repositoryPath"].string })
        taken.insert(root)
        return folders.compactMap {
            guard $0["state"] == "git", $0["hasCommits"] != false,
                  let path = $0["path"].string, !path.isEmpty, taken.insert(path).inserted else { return nil }
            return Self(name: $0["name"].string ?? path, path: path)
        }
    }

    static func review(_ request: JSON, url: URL, projectID: String) -> JSON? {
        guard let host = url.host, let number = request["number"].int else { return nil }
        var parts = url.pathComponents.dropFirst()
        guard parts.popLast() == String(number), let route = parts.popLast() else { return nil }
        var entry = request
        switch route {
        case "pull", "pulls": break
        case "merge_requests":
            guard parts.popLast() == "-" else { return nil }
            entry["provider"] = "gitlab"
        default: return nil
        }
        guard parts.count >= 2 else { return nil }
        entry["projectId"] = .string(projectID)
        entry["host"] = .string(host + (url.port.map { ":\($0)" } ?? ""))
        entry["repository"] = .string(parts.joined(separator: "/"))
        return entry
    }
}
