import Foundation

struct QueuedMessageRevision: Codable, Equatable, Sendable {
    let id: String
    let updatedAt: String

    init?(_ item: JSON) {
        // A queued turn item carries the underlying message ID separately.
        guard let id = item["messageId"].string ?? item["id"].string,
              let updatedAt = item["updatedAt"].string else { return nil }
        self.id = id
        self.updatedAt = updatedAt
    }

    var wire: JSON { ["id": .string(id), "updatedAt": .string(updatedAt)] }
}

struct QueuedEdit: Codable, Equatable {
    let runID: String
    // Drafts saved before the host guard have no revision. Recover them without sending.
    let revision: QueuedMessageRevision?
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
        revision = QueuedMessageRevision(item)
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
        let wire = draft.message.wire
        if wire.text != originalText || draft.choice?.modelSelection != originalSelection?.modelSelection ||
            files != originalFiles || !draft.attachments.isEmpty { return true }
        // Two linked machines can have the same thread ID and title.
        let original = context["records"].array ?? []
        return wire.context?["records"].array?.contains { !original.contains($0) } == true
    }

    func command(threadID: String, text: String, choice: ChatSelection?, uploads: [JSON], references: JSON? = nil) throws -> JSON {
        guard let revision else { throw ComposerProblem("The chat changed. Select the message again.") }
        var payload: JSON = [
            "type": "queued-run.edit", "commandId": .string(UUID().uuidString),
            "threadId": .string(threadID), "runId": .string(runID),
            "expectedMessage": revision.wire,
            "text": .string(text.isEmpty ? ChatTurn.attachmentPrompt : text),
        ]
        // Omitting unchanged fields preserves the run's live model choice and other clients' files.
        if let choice, choice.modelSelection != originalSelection?.modelSelection {
            payload["modelSelection"] = choice.modelSelection
        }
        if files != originalFiles || !uploads.isEmpty {
            payload["attachments"] = .array(files + uploads)
        }
        let records = context["records"].array ?? []
        let kept = Set(files.compactMap { $0["id"].string })
        let selected = references?["records"].array ?? []
        let revised = records.filter { record in
            if let id = record["attachmentId"].string {
                guard kept.contains(id) else { return false }
                if record["kind"] == "image" && text.isEmpty { return true }
            }
            return ComposerReference.label(record) == nil || selected.contains(record)
        } + selected.filter { !records.contains($0) }
        if revised != records {
            var updated: JSON = context == .null ? ["version": 1] : context
            updated["records"] = .array(revised)
            payload["context"] = updated
        }
        return payload
    }
}
