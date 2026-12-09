import Foundation

extension TimelineItem {
    var userInput: String {
        guard sender == nil, let original = raw["text"].string, original != ChatTurn.attachmentPrompt,
              raw["context"]["records"].array?.isEmpty == false || original.contains(AssistantCitation.marker) else { return text }
        return original
    }
}

// Most timeline items have no sender. Keep the payload out of the item in that case.
indirect enum MessageSender: Equatable, Sendable {
    case agent(AgentThread?)
    case automation(taskID: String?, title: String?)
    case guest(String)
    case t3Code
    case preview(String)

    static func userMessage(_ row: JSON) -> (text: String, sender: Self?) {
        let guest = row["context"]["guest"]
        if let name = guest["name"].string, let text = guest["text"].string {
            return (text, .guest(name))
        }
        let text = row["text"].string ?? ""
        if let id = row["scheduledTaskId"].string {
            return (text, .automation(taskID: id, title: nil))
        }
        let agent = row["createdBy"] == "agent"
        // A user can quote the old scheduler prefix. Only strip it with independent evidence.
        if text.hasPrefix("[Triggered by schedule task: "),
           let prefix = text.prefixMatch(of: #/\[Triggered by schedule task: ([^\r\n]+)\]\r?\n\r?\n/#.matchingSemantics(.unicodeScalar)) {
            let match = row["messageId"].string?.wholeMatch(of: #/scheduled-task-message:(.+):[0-9]+:(?:scheduled|manual)/#)
            if agent || match != nil {
                let task = Self.automation(taskID: match.map { String($0.1) }, title: String(prefix.1))
                return (String(text[prefix.range.upperBound...]), task)
            }
        }
        let body = text == ChatTurn.attachmentPrompt && row["attachments"].array?.isEmpty == false ? "" : text
        guard agent else { return (ComposerReference.display(body, context: row["context"]), nil) }
        if row["creationSource"] == "server" { return (body, .t3Code) }
        let linked = row["linkedSender"]
        if linked != .null {
            guard let environment = linked["environmentId"].string, !environment.isEmpty,
                  let thread = linked["threadId"].string, !thread.isEmpty else { return (body, .agent(nil)) }
            return (body, .agent(.linked(environment: environment, thread: thread, label: linked["title"].string ?? "")))
        }
        let local = row["senderThreadId"].string.flatMap { $0.isEmpty ? nil : AgentThread.local($0) }
        return (body, .agent(local))
    }

    var source: AgentThread? {
        if case .agent(let thread) = self { return thread }
        return nil
    }

    var folds: Bool {
        switch self {
        case .agent, .automation: true
        case .guest, .t3Code, .preview: false
        }
    }

    func header(threadTitle: String? = nil) -> TimelineRow.Header {
        switch self {
        case .agent(let source):
            var name = threadTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if name.isEmpty, case .linked(_, _, let label) = source {
                name = label.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return .init(title: name.isEmpty ? String(localized: "Agent") : name,
                         icon: "bubble.left.and.bubble.right", enabled: source != nil, action: source != nil)
        case .automation(_, let title):
            let label = String(localized: "Automation")
            return .init(title: title.map { label + " · " + $0 } ?? label, icon: "calendar.badge.clock", enabled: false)
        case .guest(let name):
            return .init(title: String(localized: "\(name) (guest)"), icon: "person.crop.circle", enabled: false)
        case .t3Code:
            return .init(title: String(localized: "Sent by T3 Code"), icon: "desktopcomputer", enabled: false)
        case .preview(let label):
            return .init(title: label, icon: "bubble.left", enabled: false)
        }
    }
}

extension ChatController {
    func senderTitle(_ source: AgentThread) -> String? {
        switch source {
        case .local(let id):
            return workspace?.snapshot.threads.first { $0.id == id }?.title
        case let .linked(environment, thread, _):
            var owner = workspace
            while let current = owner, current.environment.id != environment { owner = current.parentMachine }
            return owner?.snapshot.threads.first { $0.id == thread }?.title
        }
    }

    func openSender(_ source: AgentThread) {
        switch source {
        case .local(let id): workspace?.openThread(id, linked: true)
        case let .linked(environment, thread, _): workspace?.openThread(thread, environmentID: environment, linked: true)
        }
    }
}
