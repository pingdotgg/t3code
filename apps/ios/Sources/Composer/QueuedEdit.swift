import Foundation

struct QueuedEdit: Codable, Equatable {
    let runID: String
    let originalText: String
    let originalSelection: ChatSelection?
    let originalFiles: [JSON]
    let context: JSON
    var files: [JSON]

    init?(run: JSON, item: JSON, selection: ChatSelection?) {
        guard let id = run["id"].string, let text = item["text"].string,
              item["textOmitted"] != true, item["context"]["guest"] == .null,
              item["notification"] == .null, item["delegatedCompletion"] == .null else { return nil }
        runID = id
        originalText = text == ChatTurn.attachmentPrompt ? "" : text
        originalSelection = selection
        context = item["context"]
        originalFiles = item["attachments"].array ?? []
        files = originalFiles
    }

    func removingReferences(to file: JSON, from text: String) -> String {
        var result = text
        for record in context["records"].array ?? [] where record["attachmentId"] == file["id"] {
            guard let kind = record["kind"].string, let id = record["contextId"].string else { continue }
            let href = NSRegularExpression.escapedPattern(for: "t3-context://v1/\(kind)/\(id)")
            let pattern = #"!?(?:\[[^\]\n]*\])\("# + href + #"\)"#
            result = result.replacingOccurrences(of: pattern, with: "", options: .regularExpression)
        }
        return result
    }

    func changed(_ draft: ComposerDraft) -> Bool {
        draft.text != originalText || draft.choice?.modelSelection != originalSelection?.modelSelection ||
            files != originalFiles || !draft.attachments.isEmpty
    }

    func command(threadID: String, text: String, choice: ChatSelection?, uploads: [JSON]) -> JSON {
        var payload: JSON = [
            "type": "queued-run.edit", "commandId": .string(UUID().uuidString),
            "threadId": .string(threadID), "runId": .string(runID),
            "text": .string(text.isEmpty ? ChatTurn.attachmentPrompt : text),
        ]
        // Omitting unchanged fields preserves the run's live model choice and other clients' files.
        if let choice, choice.modelSelection != originalSelection?.modelSelection {
            payload["modelSelection"] = choice.modelSelection
        }
        if files != originalFiles || !uploads.isEmpty {
            payload["attachments"] = .array(files + uploads)
        }
        if files != originalFiles, let records = context["records"].array {
            let kept = Set(files.compactMap { $0["id"].string })
            var updated = context
            updated["records"] = .array(records.filter { record in
                guard let id = record["attachmentId"].string else { return true }
                return kept.contains(id)
            })
            payload["context"] = updated
        }
        return payload
    }
}
