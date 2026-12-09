import Foundation

enum ReviewKind: String, Codable {
    case pullRequest = "pullRequests"
    case issue = "issues"

    var states: [String] {
        self == .issue ? ["open", "closed", "all"] : ["open", "merged", "closed", "all"]
    }

    var involvement: [String] {
        self == .issue ? ["all", "assigned", "authored", "mentioned"] : ["all", "reviewing", "authored"]
    }

    func list(projectID: String?, state: String, involvement: String, search: String, cursors: JSON?, refresh: Bool) -> JSON {
        var payload: JSON = [
            "state": .string(state),
            "involvement": .string(involvement), "limit": 40,
        ]
        if let projectID { payload["projectId"] = .string(projectID) }
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        if !query.isEmpty { payload["query"] = .string(String(query.prefix(200))) }
        if let cursors { payload["cursors"] = cursors }
        if refresh && self == .issue { payload["refresh"] = true }
        return payload
    }
}

struct ReviewItem: Codable, Equatable {
    let kind: ReviewKind
    let reference: JSON
    let key: String
    let title: String
    let url: URL?
    let state: String
    let category: String
    let isDraft: Bool
    let author: String?
    let updated: String
    let checks: String?

    init?(_ entry: JSON, kind: ReviewKind) {
        guard let title = entry["title"].string, let project = entry["projectId"].string,
              let host = entry["host"].string else { return nil }
        self.kind = kind
        self.title = title
        isDraft = entry["isDraft"].bool == true
        author = entry["author"]["login"].string
        updated = entry["updatedAt"].string ?? ""
        checks = entry["checksState"].string
        url = Self.webURL(entry["url"])
        var ref: JSON = ["projectId": .string(project), "host": .string(host)]
        switch kind {
        case .pullRequest:
            guard let number = entry["number"].int, entry["repository"].string != nil else { return nil }
            ref["repository"] = entry["repository"]
            ref["number"] = entry["number"]
            key = (entry["provider"].string == "gitlab" ? "!" : "#") + String(number)
            category = entry["state"].string ?? ""
            state = category == "open" && isDraft ? String(localized: "Draft") : category.capitalized
        case .issue:
            guard let key = entry["displayKey"].string, entry["tracker"].string != nil,
                  entry["scope"].string != nil, entry["key"].string != nil else { return nil }
            ref["tracker"] = entry["tracker"]
            ref["scope"] = entry["scope"]
            ref["key"] = entry["key"]
            self.key = key
            category = entry["state"]["category"].string ?? ""
            state = entry["state"]["name"].string ?? category.capitalized
        }
        reference = ref
    }

    static func webURL(_ value: JSON) -> URL? {
        guard let string = value.string, let url = URL(string: string),
              ["http", "https"].contains(url.scheme?.lowercased()), url.host != nil else { return nil }
        return url
    }

    var subtitle: String {
        [key, author, state, checks.map { String(localized: "Checks \($0)") }].compactMap { $0 }.joined(separator: " · ")
    }

    var prompt: String {
        let action = kind == .issue ? "Investigate this issue" : "Review this pull request"
        return "\(action)\n\n\(key) \(title)\n\(url?.absoluteString ?? "")"
    }

    static func merged(_ previous: [Self], page: [Self]) -> [Self] {
        // Trackers page independently. A later page can contain newer items from a different scope.
        var seen = Set<JSON>()
        return (page + previous).filter { seen.insert($0.reference).inserted }.sorted { $0.updated > $1.updated }
    }
}

enum ReviewReply {
    case comment, note, publicReply, thread(String)

    var title: String {
        switch self {
        case .comment: String(localized: "Add comment")
        case .note: String(localized: "Add internal note")
        case .publicReply: String(localized: "Reply to customer")
        case .thread: String(localized: "Reply")
        }
    }

    func request(for item: ReviewItem, body: String) -> (String, JSON) {
        var input = item.reference
        input["body"] = .string(body)
        switch self {
        case .thread(let id):
            input["threadId"] = .string(id)
            return ("pullRequests.replyToThread", input)
        case .note: input["audience"] = "internal"
        case .publicReply: input["audience"] = "public"
        case .comment: break
        }
        return (item.kind.rawValue + ".comment", input)
    }
}
