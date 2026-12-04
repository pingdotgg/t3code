import Foundation

enum ThreadLinks {
    // Match hostedThreadLink in packages/shared, including punctuation at the end of a sentence.
    static func hosted(environmentID: String, threadID: String) -> URL? {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        guard let environment = environmentID.addingPercentEncoding(withAllowedCharacters: allowed),
              let thread = threadID.addingPercentEncoding(withAllowedCharacters: allowed),
              !["", ".", ".."].contains(environmentID), !["", ".", ".."].contains(threadID) else { return nil }
        return URL(string: "https://app.t3.codes/threads/\(environment)/\(thread)")
    }
}

struct GuestShare: Equatable {
    let id: String
    let created: Date
    let expires: Date
    let name: String?
    let pending: [JSON]

    init?(_ value: JSON) {
        guard let id = value["id"].string,
              let created = value["createdAt"].workspaceDate,
              let expires = value["expiresAt"].workspaceDate else { return nil }
        self.id = id
        self.created = created
        self.expires = expires
        name = value["guestName"].string
        pending = (value["messages"].array ?? []).filter { $0["status"] == "pending" }
    }

    var label: String {
        if expires <= Date() { return String(localized: "Guest link expired") }
        if let name { return String(localized: "\(name) is a guest") }
        return String(localized: "Guest link active")
    }
}

// Only the create response contains the invitation. It can arrive before or after the thread update.
struct GuestInvitation {
    let share: GuestShare
    let url: URL

    init?(_ result: JSON) {
        let raw = result["share"]
        guard let share = GuestShare(raw), let text = result["url"].string, let url = URL(string: text),
              url.scheme == "https", let host = url.host, host == raw["host"].string,
              url.user == nil, url.password == nil, url.path == "/guest", url.fragment?.isEmpty == false else { return nil }
        self.share = share
        self.url = url
    }

    func isAvailable(current: GuestShare?, updatedAt: Date?, now: Date = Date()) -> Bool {
        guard share.expires > now else { return false }
        if current?.id == share.id { return current?.name == nil }
        return updatedAt.map { $0 < share.created } ?? false
    }
}

enum GuestDecision {
    case send, dismiss

    func command(threadID: String, messageID: String) -> JSON {
        let id = JSON.string(UUID().uuidString)
        var value: JSON = [
            "commandId": id, "threadId": .string(threadID), "guestMessageId": .string(messageID)
        ]
        switch self {
        case .dismiss:
            value["type"] = "thread.guest-message.dismiss"
        case .send:
            // The server supplies the guest text and files from the waiting message.
            value["type"] = "message.dispatch"
            value["messageId"] = id
            value["createdBy"] = "user"
            value["creationSource"] = "mobile"
            value["text"] = ""
            value["attachments"] = []
            value["dispatchMode"] = ["type": "queue_after_active"]
        }
        return value
    }
}
