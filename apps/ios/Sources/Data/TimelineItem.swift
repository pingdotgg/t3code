import Foundation

extension TimelineItem {
    convenience init?(wire row: JSON) {
        guard let id = row["id"].string, let type = row["type"].string else { return nil }
        if type == "dynamic_tool", let output = RichToolOutput(row) {
            self.init(id: id, kind: .assistant, text: output.text, status: row["status"].string ?? "completed",
                      createdAt: row["startedAt"].workspaceDate ?? row["updatedAt"].workspaceDate,
                      attachments: output.attachments, raw: row, runId: row["runId"].string)
            return
        }
        if let prompt = PromptHistory.render(row) {
            self.init(id: id, kind: .system, title: prompt.title, text: prompt.text,
                      status: row["status"].string ?? "completed",
                      createdAt: row["startedAt"].workspaceDate ?? row["updatedAt"].workspaceDate,
                      attachments: prompt.attachments, raw: row, runId: row["runId"].string)
            return
        }
        let kind: Kind
        let status = row["status"].string ?? "completed"
        let streaming = (row["streaming"].bool ?? (status == "running"))
            || (type == "command_execution" && (status == "pending" || status == "waiting"))
        var title = row["title"].string
        var sender: MessageSender?
        let text: String
        switch type {
        case "user_message":
            kind = .user
            (text, sender) = MessageSender.userMessage(row)
        case "assistant_message", "reasoning":
            kind = type == "assistant_message" ? .assistant : .reasoning
            text = row["text"].string ?? ""
        case "proposed_plan":
            kind = .plan
            title = title ?? String(localized: "Proposed plan")
            text = row["markdown"].string ?? ""
        case "todo_list":
            kind = .plan
            title = title ?? String(localized: "Tasks")
            text = (row["steps"].array ?? []).compactMap { step -> String? in
                guard let label = step["text"].string else { return nil }
                let mark = step["status"].string == "completed" ? "x" : " "
                return "- [\(mark)] \(label)"
            }.joined(separator: "\n")
        case "command_execution":
            kind = .tool
            // A provider can send "Ran command" before approval and keep it after a refusal.
            if title == nil || title == "Ran command" || title == "Run command" || title == "Command" {
                if status == "running" {
                    title = String(localized: "Running command")
                } else if status != "completed" || title == nil {
                    title = String(localized: "Command")
                }
            }
            text = row["input"].string ?? ""
        case "dynamic_tool":
            kind = .tool
            title = title ?? row["toolName"].string ?? String(localized: "Tool")
            let input = row["input"]
            text = input.string ?? input["path"].string ?? input["command"].string ?? input["query"].string ?? ""
        case "file_change":
            kind = .tool
            title = title ?? String(localized: "File change")
            text = row["fileName"].string ?? ""
        case "file_search", "web_search":
            kind = .tool
            title = title ?? String(localized: "Search")
            text = row["pattern"].string ?? (row["patterns"].array ?? []).compactMap(\.string).joined(separator: ", ")
        case "subagent":
            kind = .tool
            title = title ?? String(localized: "Subagent")
            text = row["result"].string ?? row["progress"].string ?? row["prompt"].string ?? ""
        case "checkpoint":
            kind = .tool
            title = title ?? String(localized: "Checkpoint")
            text = (row["files"].array ?? []).compactMap { $0["path"].string }.joined(separator: "\n")
        case "run_interrupt_result":
            kind = .system
            text = row["message"].string ?? ""
            title = text.isEmpty ? title ?? String(localized: "Interrupted") : nil
        case "error":
            kind = .system
            let failure = row["failure"]
            // The host records a stopped checkout as a retryable setup failure.
            if failure["code"] == "workspace_preparation_failed",
               failure["message"] == "Workspace preparation failed: Worktree setup cancelled." {
                title = nil
                text = String(localized: "Worktree setup stopped")
            } else {
                title = title ?? String(localized: "Error")
                text = failure["message"].string ?? ""
            }
        default:
            kind = .system
            text = ["message", "summary", "prompt", "reason", "label", "text"]
                .lazy.compactMap { row[$0].string }.first ?? ""
            if title == nil && text.isEmpty {
                title = type.replacingOccurrences(of: "_", with: " ").capitalized
            }
        }
        self.init(id: id, kind: kind, title: title, text: text, status: status,
                  isStreaming: streaming,
                  createdAt: row["startedAt"].workspaceDate ?? row["updatedAt"].workspaceDate,
                  attachments: row["attachments"].array ?? [], raw: row, runId: row["runId"].string, sender: sender)
    }
}
