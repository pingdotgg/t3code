import Foundation

struct ReviewReactions {
    static let choices: [(content: String, emoji: String)] = [
        ("thumbs-up", "👍"), ("thumbs-down", "👎"), ("laugh", "😄"), ("hooray", "🎉"),
        ("confused", "😕"), ("heart", "❤️"), ("rocket", "🚀"), ("eyes", "👀"),
    ]

    struct Count {
        var total: Int
        var mine: Bool
        let actors: [String]
    }

    let subjectID: String?
    let canReact: Bool
    private(set) var counts: [String: Count] = [:]

    init?(item: ReviewItem, access: ReviewAccess, source: JSON, isComment: Bool = false) {
        guard source.object != nil, item.kind == .pullRequest || source["reactions"].array != nil else { return nil }
        if isComment {
            guard let id = source["id"].string, !id.isEmpty else { return nil }
            subjectID = id
        } else {
            subjectID = nil
        }
        canReact = access.writable && access.detail["capabilities"]["reactions"].bool == true &&
            !(access.detail["provider"] == "gitcafe" && source["kind"] == "review")
        for reaction in source["reactions"].array ?? [] {
            guard let content = reaction["content"].string, let count = reaction["count"].int, count > 0 else { continue }
            counts[content] = Count(total: count, mine: reaction["viewerHasReacted"].bool == true,
                                    actors: reaction["actors"].array?.compactMap(\.string) ?? [])
        }
        if !canReact && counts.isEmpty { return nil }
    }

    mutating func toggle(_ content: String, item: ReviewItem) -> (method: String, payload: JSON)? {
        guard canReact, Self.choices.contains(where: { $0.content == content }) else { return nil }
        var count = counts[content] ?? Count(total: 0, mine: false, actors: [])
        count.mine.toggle()
        count.total += count.mine ? 1 : -1
        counts[content] = count.total > 0 ? count : nil
        var payload = item.reference
        if let subjectID { payload["subjectId"] = .string(subjectID) }
        payload["content"] = .string(content)
        payload["reacted"] = .bool(count.mine)
        return (item.kind == .issue ? "issues.react" : "pullRequests.setReaction", payload)
    }
}
