import Foundation

enum PromptHistory {
    typealias Presentation = (title: String, text: String, attachments: [JSON])

    static func render(_ row: JSON) -> Presentation? {
        let request = row["resolvedRequest"]
        switch row["type"].string {
        case "user_input_request":
            return questions(row, request)
        case "approval_request":
            let decision = request["decision"].string
            let label = (row["options"].array ?? []).first { $0["decision"].string == decision }?["label"].string
            let title: String = switch decision {
            case "accept": String(localized: "Allowed once")
            case "acceptForSession": String(localized: "Allowed for this session")
            case "acceptAlways": String(localized: "Always allowed")
            case "decline": String(localized: "Declined")
            case "cancel": String(localized: "Cancelled")
            default: closed(request) ? String(localized: "Approval closed") : String(localized: "Approval request")
            }
            let text = [row["appName"].string, row["prompt"].string, request["feedback"].string]
                .compactMap { $0 }.joined(separator: "\n")
            return (visibleApprovalText(label ?? title), visibleApprovalText(text), [])
        case "feedback_request":
            let title: String = switch row["feedbackStatus"].string {
            case "sent": String(localized: "Feedback sent")
            case "declined", "cancelled": String(localized: "Feedback not sent")
            default: String(localized: "Review feedback")
            }
            return (title, row["preview"]["subject"].string ?? "", [])
        case "handoff_request":
            let title: String = switch row["handoffStatus"].string {
            case "accepted": String(localized: "Move accepted")
            case "declined", "cancelled": String(localized: "Move declined")
            default: String(localized: "Move thread")
            }
            return (title, row["acceptedLabel"].string ?? row["label"].string ?? "", [])
        case "secret_request":
            let title: String = switch row["secretStatus"].string {
            case "pending": row["requestFromOtherThread"] == true ? String(localized: "Waiting in the original thread") : String(localized: "Secret request")
            case "saved": String(localized: "Saved securely")
            case "declined": String(localized: "Declined")
            default: String(localized: "Request ended")
            }
            return (title, visibleApprovalText(row["label"].string ?? ""), [])
        case "link_request":
            if row["linkStatus"] == "failed" {
                let disabled = row["failure"].string?.contains("Linked environments is off on that machine.") == true
                let next = disabled ? String(localized: "On the other machine, turn on Linked environments in Settings → Labs.")
                    : String(localized: "Check the address and access level. Try again with a new pairing code.")
                return (String(localized: "Could not link machine"), next, [])
            }
            let title: String = switch row["linkStatus"].string {
            case "linked": String(localized: "Machine linked")
            case "pending": row["requestFromOtherThread"] == true ? String(localized: "Waiting in the original thread") : String(localized: "Link a machine")
            case "declined": String(localized: "Declined")
            default: String(localized: "Link request closed")
            }
            let access = row["linkedAccess"].string.flatMap(PeerLinkAccess.init)?.title
            let text = [row["linkedLabel"].string ?? row["reason"].string, access].compactMap { $0 }.joined(separator: " · ")
            return (title, visibleApprovalText(text), [])
        default:
            return nil
        }
    }

    private static func closed(_ request: JSON) -> Bool {
        request["status"] == "cancelled" || request["status"] == "expired"
    }

    private static func questions(_ row: JSON, _ request: JSON) -> Presentation {
        let payload = row["questionAnswer"]
        let questions = row["questions"].array ?? []
        let answers = payload["answers"].object ?? request["answers"].object ?? [:]
        let labels = payload["questionTextById"].object ?? [:]
        let files = payload["attachmentsByQuestionId"].object ?? [:]
        let answered = payload != .null || request["status"] == "resolved"
        var ids = questions.compactMap { $0["id"].string }
        let extras = Set(labels.keys).union(answers.keys).union(files.keys).subtracting(ids)
        ids.append(contentsOf: extras.sorted())
        var blocks: [String] = []
        var attachments: [JSON] = []
        for id in ids {
            let question = questions.first { $0["id"].string == id }
            let title = labels[id]?.string ?? question?["question"].string ?? id
            let value = answerText(answers[id] ?? .null, options: question?["options"].array ?? [])
            blocks.append(value.isEmpty ? title : title + "\n" + value)
            attachments.append(contentsOf: files[id]?.array ?? [])
        }
        let title = answered ? String(localized: "Answers") :
            closed(request) ? String(localized: "Questions closed") : String(localized: "Questions")
        return (title, blocks.joined(separator: "\n\n"), attachments)
    }

    private static func answerText(_ value: JSON, options: [JSON]) -> String {
        switch value {
        case .string(let text):
            if let label = options.first(where: { $0["value"].string == text })?["label"].string { return label }
            guard text.contains("<t3_context") else { return text }
            // A context chip is followed by its provider payload. Keep typed XML unless the IDs match.
            return text.replacingOccurrences(
                of: #"\[([A-Z][^\[\];\n]*): ([^\[\];\n]*); ref=([^\[\]\s]+)\]\n\n<t3_context version="1">\n<context kind="[^"]+" id="\3"(?s:.*?)</t3_context>"#,
                with: "[$1: $2]", options: .regularExpression
            )
        case .array(let values):
            return values.map { answerText($0, options: options) }.filter { !$0.isEmpty }.joined(separator: ", ")
        case .object:
            return answerText(value["answers"], options: options)
        default:
            return ""
        }
    }
}
