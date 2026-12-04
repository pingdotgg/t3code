import Foundation

struct ThreadPrompt: Equatable, Sendable {
    enum Kind: Sendable { case approval, questions, plan, feedback, handoff, usage }
    struct Key: Hashable {
        let thread: String
        let id: String
        let kind: Kind
    }
    let threadID: String
    let id: String
    let kind: Kind
    let request: JSON
    let item: JSON
    let actionable: Bool
    var origin: String?
    var key: Key { Key(thread: threadID, id: id, kind: kind) }

    var title: String {
        switch kind {
        case .approval: origin.map { String(localized: "Approval from \($0)") } ?? String(localized: "Review approval")
        case .questions: String(localized: "Answer questions")
        case .plan: String(localized: "Review plan")
        case .feedback: String(localized: "Feedback for the T3 team")
        case .handoff:
            switch item["state"].string {
            case "departed": String(localized: "Open moved thread")
            case "pending", "departing": String(localized: "Moving thread")
            case "failed": String(localized: "Move failed")
            default: String(localized: "Move thread")
            }
        case .usage: String(localized: "Usage limit reached")
        }
    }

    var symbol: String {
        switch kind {
        case .approval: "hand.raised"
        case .questions: "questionmark.bubble"
        case .plan: "list.bullet.clipboard"
        case .feedback: "text.bubble"
        case .handoff: "arrow.right.arrow.left"
        case .usage: "gauge.with.dots.needle.100percent"
        }
    }

    var summary: String? {
        let text: String? = switch kind {
        case .approval: item["appName"].string ?? item["prompt"].string ?? request["kind"].string
        case .questions: item["questions"][0]["question"].string
        case .plan: nil
        case .feedback: item["preview"]["subject"].string
        case .handoff: item["label"].string
        case .usage: item["usageLimitResetAt"].workspaceDate?.formatted(date: .abbreviated, time: .shortened)
        }
        return text.map { visibleApprovalText(String($0.prefix(120))).split(whereSeparator: \.isWhitespace).joined(separator: " ") }
    }

    enum Response {
        case approve(String, feedback: String?)
        case answer([String: JSON])
        case dismiss
        case implement(String)
        case feedback(send: Bool, includeConversation: Bool)
        case move(environment: String, project: String?)
        case cancelMove
        case recovery(JSON)
    }
}

extension ThreadPrompt {
    func feedbackPreview(includingConversation: Bool) -> JSON {
        var preview = item["preview"]
        if includingConversation, item["conversationTrace"] != .null { preview["trace"] = item["conversationTrace"] }
        return preview
    }

    var moveFields: JSON {
        var fields: JSON = ["threadId": .string(threadID)]
        if item["type"] == "handoff_request" { fields["turnItemId"] = .string(id) }
        return fields
    }
}

extension ThreadDetail {
    func planPrompt(_ id: String) -> ThreadPrompt? {
        let plan = plans.last { $0["id"].string == id && $0["kind"].string == "proposed_plan" }
        let item: JSON
        if let plan, plan["markdown"].string?.isEmpty == false {
            item = plan
        } else if let row = items.last(where: {
            $0.raw["type"].string == "proposed_plan" && $0.raw["planId"].string == id
        }) {
            item = row.raw
        } else {
            return nil
        }
        return ThreadPrompt(
            threadID: thread.id, id: id, kind: .plan, request: .null, item: item,
            actionable: plan?["status"].string == "active" && !thread.isRunning
        )
    }

    var prompts: [ThreadPrompt] {
        var result = pendingRequests.compactMap { request -> ThreadPrompt? in
            guard let id = request["id"].string, let kind = request["kind"].string,
                  kind != "auth_refresh", kind != "dynamic_tool_call" else { return nil }
            let questions = kind == "user_input"
            let type = questions ? "user_input_request" : "approval_request"
            let item = requestItems.last { $0["type"].string == type && $0["requestId"].string == id }
            let capability = request["responseCapability"]["type"].string
            return ThreadPrompt(
                threadID: thread.id, id: id, kind: questions ? .questions : .approval,
                request: request, item: item ?? .null,
                actionable: item != nil && (capability == "live" || (questions && capability == "message"))
            )
        }
        for item in requestItems where item["threadId"].string == thread.id {
            guard let id = item["id"].string else { continue }
            if item["type"] == "feedback_request", item["feedbackStatus"] == "pending" {
                result.append(ThreadPrompt(threadID: thread.id, id: id, kind: .feedback, request: .null,
                                           item: item, actionable: true))
            } else if item["type"] == "handoff_request", item["handoffStatus"] == "pending" {
                result.append(ThreadPrompt(threadID: thread.id, id: id, kind: .handoff, request: .null,
                                           item: item, actionable: canStartMove))
            }
        }
        let handoff = thread.raw["handoff"]
        if let id = handoff["handoffId"].string {
            result.append(ThreadPrompt(threadID: thread.id, id: id, kind: .handoff, request: .null,
                                       item: handoff, actionable: handoff["state"] == "pending" || handoff["state"] == "failed"))
        }
        if !thread.isRunning,
           let id = plans.last(where: { $0["kind"].string == "proposed_plan" && $0["status"].string == "active" })?["id"].string,
           let plan = planPrompt(id) {
            result.append(plan)
        }
        return result
    }

    var canStartMove: Bool {
        let move = thread.raw["handoff"]
        return !isCached && thread.archivedAt == nil && (move == .null || move["state"] == "failed")
    }
}
