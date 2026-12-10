import Foundation

struct ComposerSubmission: Sendable {
    let text: String
    let attachments: [JSON]
    let selection: ChatSelection
    let checkout: JSON
    var context: JSON?
}

struct DraftSubmission: Sendable {
    let message: DraftMessage
    let workspace: JSON?
    let text: String
    let selection: ChatSelection
    let delivery: MessageDelivery
}

struct DraftMessage: Codable, Equatable, Sendable {
    let text: String
    let attachments: [ComposerAttachment]
    let freshContext: Bool
    var references: [ComposerReference]?

    var wire: (text: String, context: JSON?) {
        if !attachments.isEmpty, text.allSatisfy(\.isWhitespace) {
            let images = attachments.compactMap(\.imageRecord)
            if !images.isEmpty { return (text, ["version": 1, "records": .array(images)]) }
        }
        return ComposerReference.encode(text, references: references)
    }

    func uploadedContext(_ uploads: [JSON], keeping existing: [JSON] = []) throws -> JSON? {
        let context = self.context
        guard var result = context, let records = result["records"].array,
              records.contains(where: { $0["kind"] == "image" || $0["kind"] == "file" }) else { return context }
        let ids = attachments.map { $0.id.uuidString } + existing.compactMap { $0["id"].string }
        result["records"] = .array(try ComposerAttachment.rebind(records, from: ids, to: uploads + existing))
        return result
    }

    var context: JSON? { wire.context }
}

// Remember what the user saw without freezing the host's default permissions or model options.
struct DraftModel: Codable, Equatable {
    let instanceId: String
    let model: String
    let name: String
    let providerName: String

    func matches(_ choice: ChatSelection) -> Bool {
        instanceId == choice.instanceId && model == choice.model
    }
}

struct ComposerDraft: Codable, Equatable {
    static let maxInputLength = 120_000

    var text = ""
    var references: [ComposerReference]?
    var attachments: [ComposerAttachment] = []
    var choice: ChatSelection?
    // A send can finish before the chat reports its new model, even across a relaunch.
    var choiceSubmitted: Bool?
    var modelHint: DraftModel?
    var freshContext: Bool?
    var edit: QueuedEdit?
    var workspace: JSON?
    var initialWorkspace: JSON?
    var reviewOrigin: ReviewItem?
    // Older drafts kept one queued message in the editor as well as in outbox.
    var outbox: OfflineSend?
    var queuedSends: [OfflineSend]?
    var pendingSend: PendingSend?
    var savedMessages: [SavedMessage]?

    // A rejected edit is a separate draft. It must never inherit delivery intent
    // or be included when the user sends the original message.
    struct SavedMessage: Codable, Equatable {
        let message: DraftMessage
        let choice: ChatSelection?
        let modelHint: DraftModel?
        let fromQueue: Bool
        let queuedRunID: String?
        let queuedMessageID: String?
        let queuedFileNames: [String]?
        let queuedModelChanged: Bool?
        let removedQueuedFileIDs: Set<String>?

        init(_ draft: ComposerDraft) {
            message = draft.message
            choice = draft.choice
            modelHint = draft.modelHint
            fromQueue = draft.edit != nil
            queuedRunID = draft.edit?.runID
            queuedMessageID = draft.edit?.revision?.id
            queuedFileNames = draft.edit?.files.compactMap { $0["name"].string }
            queuedModelChanged = draft.edit.map { draft.choice?.modelSelection != $0.originalSelection?.modelSelection }
            removedQueuedFileIDs = draft.edit.flatMap { edit in
                let removed = Set(edit.originalFiles.compactMap { $0["id"].string })
                    .subtracting(edit.files.compactMap { $0["id"].string })
                return removed.isEmpty ? nil : removed
            }
        }

        var preview: String {
            let text = message.text.prefix(85).split(whereSeparator: \.isWhitespace).joined(separator: " ")
            let parts = ([text] + message.attachments.prefix(2).map(\.name)).filter { !$0.isEmpty }
            return parts.isEmpty ? queuedFileNames?.first ?? choice?.model ?? "" : parts.joined(separator: " · ")
        }

        // An edit only chooses a model. The permission and Plan settings in the saved snapshot can be stale.
        func modelWithCurrentModes(_ current: ChatSelection?) -> ChatSelection? {
            guard fromQueue, let choice else { return choice }
            return ChatSelection(instanceId: choice.instanceId, model: choice.model,
                                 runtimeMode: current?.runtimeMode ?? "approval-required",
                                 interactionMode: current?.interactionMode ?? "default", options: choice.options)
        }

        func replacing(_ edit: QueuedEdit) throws -> ComposerDraft {
            guard let queuedMessageID, edit.runID == queuedRunID, edit.revision?.id == queuedMessageID else {
                throw ComposerProblem("The chat changed. Select the message again.")
            }
            var edit = edit
            if let removedQueuedFileIDs {
                edit.files.removeAll { file in file["id"].string.map(removedQueuedFileIDs.contains) == true }
            }
            try ComposerAttachment.validate(message.attachments, existing: edit.files)
            let model = queuedModelChanged == true ? modelWithCurrentModes(edit.originalSelection) : edit.originalSelection
            return ComposerDraft(text: message.text, references: message.references, attachments: message.attachments,
                                 choice: model, edit: edit)
        }
    }

    var queue: [OfflineSend] {
        get { queuedSends ?? [] }
        set { queuedSends = newValue.isEmpty ? nil : newValue }
    }
    var waitingToSend: Bool { queue.first?.paused == false && pendingSend == nil }
    var hasUnsentWork: Bool { hasContent || pendingSend != nil || !queue.isEmpty || savedMessages?.isEmpty == false }
    var localFiles: [ComposerAttachment] {
        let saved = savedMessages?.flatMap { $0.message.attachments } ?? []
        return attachments + saved + (pendingSend?.message.attachments ?? []) + queue.flatMap { $0.attempt.message.attachments }
    }

    mutating func takeSavedMessage(_ saved: SavedMessage, discard: Bool, current: ChatSelection? = nil) -> Bool {
        guard edit == nil, pendingSend == nil, var messages = savedMessages,
              let index = messages.firstIndex(of: saved) else { return false }
        messages.remove(at: index)
        savedMessages = messages.isEmpty ? nil : messages
        if !discard {
            switchMessage(to: saved.message, choice: saved.modelWithCurrentModes(current), hint: saved.modelHint, savingAt: index)
        }
        return true
    }

    mutating func restoreOffline(_ send: OfflineSend) -> Bool {
        guard edit == nil, pendingSend == nil, let index = queue.firstIndex(of: send) else { return false }
        queue.remove(at: index)
        // A follow-up may depend on the message being withdrawn.
        if index < queue.count { queue[index].paused = true }
        // A cold preview omits provider options. Keep following the live selection unless it was changed explicitly.
        let followsThread = send.cachedModelFingerprint != nil && send.selection == send.previous
        let hint = modelHint?.matches(send.selection) == true ? modelHint : nil
        switchMessage(to: send.attempt.message, choice: followsThread ? nil : send.selection, hint: hint, savingAt: 0)
        return true
    }

    mutating func restoreForRetry(_ prompt: DraftMessage) throws {
        guard edit == nil, pendingSend == nil else {
            throw ComposerProblem("Check the previous send before changing this draft.")
        }
        guard !prompt.attachments.isEmpty || !prompt.text.allSatisfy(\.isWhitespace) else {
            throw WorkspaceReadError.missingItem
        }
        try ComposerAttachment.validate(prompt.attachments)
        // Keep the other draft's model and permissions with that draft. Retry follows the thread.
        switchMessage(to: prompt, choice: nil, hint: nil, savingAt: 0)
    }

    private mutating func switchMessage(to message: DraftMessage, choice: ChatSelection?, hint: DraftModel?, savingAt index: Int) {
        if !text.isEmpty || !attachments.isEmpty {
            var messages = savedMessages ?? []
            messages.insert(SavedMessage(self), at: index)
            savedMessages = messages
        }
        text = message.text
        references = message.references
        attachments = message.attachments
        freshContext = message.freshContext ? true : nil
        self.choice = choice
        choiceSubmitted = nil
        modelHint = hint
    }

    var message: DraftMessage {
        DraftMessage(text: text, attachments: attachments, freshContext: freshContext == true, references: references)
    }
    var hasContent: Bool {
        !attachments.isEmpty || edit?.files.isEmpty == false || text.rangeOfCharacter(from: .whitespacesAndNewlines.inverted) != nil
    }

    func quoteInsertion(_ quote: String, replacing selection: NSRange) throws -> String {
        guard let range = Range(selection, in: text) else { throw CancellationError() }
        let before = text[..<range.lowerBound]
        let separator = before.isEmpty || before.hasSuffix("\n\n") ? "" : before.hasSuffix("\n") ? "\n" : "\n\n"
        let lines = quote.trimmingCharacters(in: .newlines).split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let insertion = separator + lines.map { "> " + $0 }.joined(separator: "\n") + "\n\n"
        guard text.utf16.count - selection.length + insertion.utf16.count <= Self.maxInputLength else {
            throw ComposerProblem("This quote would make the message too long. Shorten the draft or select less text.")
        }
        return insertion
    }

    func pastedFileName(_ paste: String, replacing selection: NSRange, maxBytes: Int?, pending: Set<String>) throws -> String? {
        let tooLong = text.utf16.count - selection.length + paste.utf16.count > Self.maxInputLength
        let bytes = paste.utf8.count
        guard bytes > 0, tooLong || bytes >= 32 * 1024 else { return nil }
        let existing = edit?.files ?? []
        guard let maxBytes, bytes <= min(maxBytes, ComposerAttachment.maxFileBytes),
              existing.count + attachments.count + pending.count < 100 else {
            if tooLong { throw ComposerProblem("Pasted text is too large for this message. Remove some text or an attachment, then paste again.") }
            return nil
        }
        var names = pending
        for file in attachments { names.insert(file.name.lowercased()) }
        for file in existing { if let name = file["name"].string { names.insert(name.lowercased()) } }
        var name = "pasted-text.txt"
        var number = 2
        while names.contains(name) {
            name = "pasted-text-\(number).txt"
            number += 1
        }
        return name
    }

    mutating func prefill(_ prompt: String, selection: ChatSelection?) throws {
        guard self == Self(workspace: workspace, initialWorkspace: initialWorkspace) else { throw ComposerProblem("This draft already has changes. Send or clear it before opening the prompt.") }
        text = prompt
        choice = selection
    }

    mutating func append(_ message: String, files: [ComposerAttachment]) throws {
        try ComposerAttachment.validate(attachments + files)
        text = [text, message].filter { !$0.isEmpty }.joined(separator: "\n\n")
        attachments += files
    }

    mutating func mergeAfterLaunch(_ source: ComposerDraft) {
        appendText(source.text, references: source.references)
        attachments += source.attachments
        if choice == nil {
            if source.choice != nil || modelHint == nil { modelHint = source.modelHint }
            choice = source.choice
            choiceSubmitted = source.choiceSubmitted
        }
        freshContext = freshContext ?? source.freshContext
        queue += source.queue
        if let saved = source.savedMessages { savedMessages = (savedMessages ?? []) + saved }
    }

    mutating func acknowledge(_ submitted: DraftMessage) {
        let length = submitted.text.utf16.count
        if text.hasPrefix(submitted.text),
           (references ?? []).filter({ $0.range.location < length }) == submitted.references ?? [] {
            text.removeFirst(submitted.text.count)
            adjustReferences(replacing: NSRange(location: 0, length: length), delta: -length)
        }
        if submitted.freshContext { freshContext = nil }
        let sent = Set(submitted.attachments.map(\.id))
        for file in attachments where sent.contains(file.id) { removeReferences(to: file.id.uuidString) }
        attachments.removeAll { sent.contains($0.id) }
    }

    mutating func appendText(_ value: String, references additions: [ComposerReference]?, first: Bool = false) {
        guard !value.isEmpty else { return }
        let separator = text.isEmpty ? "" : "\n\n"
        let offset = (first ? value : text).utf16.count + separator.utf16.count
        let shifted = (first ? references : additions)?.map { ref in
            var next = ref
            next.range.location += offset
            return next
        }
        text = first ? value + separator + text : text + separator + value
        let all = ((first ? additions : references) ?? []) + (shifted ?? [])
        references = all.isEmpty ? nil : all
    }

    mutating func removeReferences(to attachmentID: String) {
        for ref in (references ?? []).reversed() where ref.record["attachmentId"].string == attachmentID {
            guard let range = Range(ref.range, in: text), String(text[range]) == ComposerReference.label(ref.record) else { continue }
            text.removeSubrange(range)
            adjustReferences(replacing: ref.range, delta: -ref.range.length)
        }
    }

    // Editing a label turns it back into ordinary text. Edits before it move the binding.
    mutating func adjustReferences(replacing range: NSRange, delta: Int) {
        guard let references else { return }
        let next = references.compactMap { ref -> ComposerReference? in
            if NSMaxRange(ref.range) <= range.location { return ref }
            guard ref.range.location >= NSMaxRange(range) else { return nil }
            var moved = ref
            moved.range.location += delta
            return moved
        }
        self.references = next.isEmpty ? nil : next
    }
}

@MainActor enum ComposerDrafts {
    static let didPersist = Notification.Name("ComposerDrafts.didPersist")
    private static let prefix = "composer.draft."
    private static var changes: [String: ComposerDraft] = [:]
    private static var flush: Task<Void, Never>?

    static func keys(startingWith start: String) -> [String] {
        let saved = UserDefaults.standard.dictionaryRepresentation().keys
            .filter { $0.hasPrefix(prefix + start) }.map { String($0.dropFirst(prefix.count)) }
        return Array(Set(saved).union(changes.keys.filter { $0.hasPrefix(start) }))
    }

    static func read(_ key: String) -> ComposerDraft {
        readIfValid(key) ?? .init()
    }

    static func readIfValid(_ key: String) -> ComposerDraft? {
        if let draft = changes[key] { return draft }
        guard let value = UserDefaults.standard.object(forKey: prefix + key) else { return .init() }
        guard let data = value as? Data else { return nil }
        guard var draft = try? JSONDecoder().decode(ComposerDraft.self, from: data) else { return nil }
        if let old = draft.outbox, draft.queue.isEmpty {
            draft.outbox = nil
            draft.queue = [old]
            if old.attempt.message == draft.message { draft.acknowledge(old.attempt.message) }
        }
        return draft
    }

    static func save(_ draft: ComposerDraft, for key: String) {
        changes[key] = draft
        guard flush == nil else { return }
        flush = Task {
            try? await Task.sleep(for: .milliseconds(200))
            persist()
            flush = nil
        }
    }

    static func persist() {
        for (key, draft) in changes {
            let value = draft == ComposerDraft() ? nil : try? JSONEncoder().encode(draft)
            UserDefaults.standard.set(value, forKey: prefix + key)
        }
        guard !changes.isEmpty else { return }
        let saved = changes
        changes.removeAll()
        NotificationCenter.default.post(name: didPersist, object: saved)
    }

    // Another draft or an unconfirmed send can still reference the same local file.
    static func unusedFiles(_ files: [ComposerAttachment], excluding key: String? = nil) -> [ComposerAttachment]? {
        guard !files.isEmpty else { return [] }
        var unused = Set(files.map(\.id))
        for id in keys(startingWith: "") where id != key {
            guard let saved = readIfValid(id) else { return nil }
            unused.subtract(saved.localFiles.map(\.id))
            if unused.isEmpty { return [] }
        }
        return files.filter { unused.contains($0.id) }
    }

    static func removeUnused(_ files: [ComposerAttachment]) {
        unusedFiles(files)?.forEach { $0.remove() }
    }

    static func remove(environmentID: String) {
        var files: [ComposerAttachment] = []
        for id in keys(startingWith: environmentID + "/") {
            let draft = read(id)
            files += draft.localFiles
            changes[id] = .init()
        }
        persist()
        removeUnused(files)
    }
}

extension DraftMessage {
    // Sending or discarding either draft must leave the other draft's files intact.
    @concurrent func independentDraft(includeReferences: Bool = true) async throws -> ComposerDraft {
        var copy = ComposerDraft(text: text)
        do {
            for file in attachments {
                let id = UUID()
                var next = ComposerAttachment(id: id, name: file.name, mimeType: file.mimeType,
                                              sizeBytes: file.sizeBytes, pastedText: file.pastedText,
                                              asFile: file.asFile, imageRecord: file.imageRecord)
                next.imageRecord?["attachmentId"] = .string(id.uuidString)
                copy.attachments.append(next)
                try next.copyBytes(from: file.fileURL)
            }
            if var refs = references {
                if !includeReferences { refs.removeAll { $0.record["attachmentId"] == .null } }
                let records = try ComposerAttachment.rebind(refs.map(\.record), from: attachments.map { $0.id.uuidString },
                                                            to: copy.attachments.map(\.localFile))
                for index in refs.indices { refs[index].record = records[index] }
                copy.references = refs.isEmpty ? nil : refs
            }
            return copy
        } catch {
            copy.attachments.forEach { $0.remove() }
            throw error
        }
    }
}
