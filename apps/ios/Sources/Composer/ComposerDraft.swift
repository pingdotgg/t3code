import Foundation
import SQLite3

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

    // As in the mobile composer, other context labels alone are not a caption.
    var hasPromptText: Bool {
        var start = text.startIndex
        for ref in references ?? [] {
            guard ref.record["kind"] != "assistant-citation", let span = Range(ref.range, in: text),
                  start <= span.lowerBound, String(text[span]) == ComposerReference.label(ref.record),
                  text[start..<span.lowerBound].allSatisfy(\.isWhitespace) else { return true }
            start = span.upperBound
        }
        return !text[start...].allSatisfy(\.isWhitespace)
    }

    var wire: (text: String, context: JSON?) {
        if !attachments.isEmpty, text.allSatisfy(\.isWhitespace) {
            let images = attachments.compactMap(\.imageRecord)
            if !images.isEmpty { return (text, ["version": 1, "records": .array(images)]) }
        }
        let encoded = ComposerReference.encode(text, references: references)
        if !attachments.isEmpty, encoded.context != nil,
           references?.allSatisfy({ $0.record["kind"] == "image" }) == true, !hasPromptText {
            return ("", encoded.context)
        }
        return encoded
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

        // A separate draft has only local files. A replacement can also keep
        // server files, but an identically named new file is not the same one.
        func references(keeping files: [JSON] = []) -> [ComposerReference]? {
            guard fromQueue, let refs = message.references else { return message.references }
            let available = Set(message.attachments.map { $0.id.uuidString } + files.compactMap { $0["id"].string })
            let kept = refs.filter { $0.attachmentID.map(available.contains) ?? true }
            return kept.isEmpty ? nil : kept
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
            return ComposerDraft(text: message.text, references: references(keeping: edit.files), attachments: message.attachments,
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
            var message = saved.message
            message.references = saved.references()
            switchMessage(to: message, choice: saved.modelWithCurrentModes(current), hint: saved.modelHint, savingAt: index)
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

    @discardableResult
    mutating func removeReferences(to attachmentID: String, selection: NSRange = NSRange()) -> NSRange {
        var selection = selection
        for ref in (references ?? []).reversed() where ref.record["attachmentId"].string == attachmentID {
            guard let range = Range(ref.range, in: text), String(text[range]) == ComposerReference.label(ref.record) else { continue }
            selection = AttachmentInsertion.moving(selection, replacing: ref.range, length: 0)
            text.removeSubrange(range)
            adjustReferences(replacing: ref.range, delta: -ref.range.length)
        }
        return selection
    }

    // Edits before a label move its binding. Replacing the label drops it.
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

extension ComposerDraft {
    enum AttachmentTarget {
        case local(ComposerAttachment)
        case queued(JSON, [JSON])
    }

    func target(for ref: ComposerReference) -> AttachmentTarget? {
        guard let id = ref.attachmentID, references?.contains(ref) == true else { return nil }
        if let file = attachments.first(where: { $0.id.uuidString == id }) { return .local(file) }
        guard let files = edit?.files, let file = files.first(where: { $0["id"].string == id }) else { return nil }
        return .queued(file, files)
    }

    struct AttachmentInsertion {
        let text: String
        let selection: NSRange

        // A picker can finish after more typing. Follow an unchanged prefix or suffix.
        // Never delete a selection that the user has since edited.
        func range(in current: String) -> NSRange {
            let end = NSRange(location: current.utf16.count, length: 0)
            guard let captured = Range(selection, in: text) else { return end }
            if current.utf8.elementsEqual(text.utf8) { return selection }
            guard selection.length == 0 else { return end }
            if current.utf8.starts(with: text[..<captured.lowerBound].utf8) { return selection }
            let suffix = text[captured.upperBound...]
            guard current.utf8.suffix(suffix.utf8.count).elementsEqual(suffix.utf8) else { return end }
            return NSRange(location: current.utf16.count - suffix.utf16.count, length: 0)
        }

        static func moving(_ selection: NSRange, replacing range: NSRange, length: Int) -> NSRange {
            if selection.length > 0 && NSMaxRange(selection) <= range.location { return selection }
            func moved(_ offset: Int) -> Int {
                if offset < range.location { return offset }
                return max(offset, NSMaxRange(range)) + length - range.length
            }
            let start = moved(selection.location)
            return NSRange(location: start, length: moved(NSMaxRange(selection)) - start)
        }
    }

    // Treat a tappable label as one item. A caret inside it types after it.
    func referenceEditRange(_ range: NSRange) -> NSRange? {
        guard let refs = references else { return nil }
        var replacement: NSRange?
        for ref in refs where ref.opensInComposer {
            if NSIntersectionRange(ref.range, range).length > 0 {
                replacement = NSUnionRange(replacement ?? range, ref.range)
            } else if range.length == 0, ref.range.location < range.location, range.location < NSMaxRange(ref.range) {
                replacement = NSRange(location: NSMaxRange(ref.range), length: 0)
            }
        }
        return replacement
    }

    // A file can have several labels. Only deleting its last label detaches it.
    // A photo still has its own thumbnail, even after its inline label is cut.
    mutating func replaceReferenceText(_ range: NSRange, with value: String) {
        let old = Set(references?.compactMap(\.attachmentID) ?? [])
        text = (text as NSString).replacingCharacters(in: range, with: value)
        adjustReferences(replacing: range, delta: value.utf16.count - range.length)
        let removed = old.subtracting(references?.compactMap(\.attachmentID) ?? [])
        guard !removed.isEmpty else { return }
        attachments.removeAll { !$0.sendsAsImage && removed.contains($0.id.uuidString) }
        edit?.files.removeAll { $0["type"] == "file" && removed.contains($0["id"].string ?? "") }
    }

    mutating func replaceAttachment(_ original: ComposerAttachment, with file: ComposerAttachment,
                                    selection: NSRange) throws -> NSRange {
        let id = original.id.uuidString
        guard let index = attachments.firstIndex(of: original),
              attachments.count(where: { $0.id == original.id }) == 1,
              edit?.files.contains(where: { $0["id"].string == id }) != true else {
            throw ComposerProblem("Open a writable draft first.")
        }
        var next = self
        next.attachments[index] = file
        try ComposerAttachment.validate(next.attachments, existing: edit?.files ?? [])
        // Each mention keeps its context ID. The new bytes need a separate attachment ID for Undo.
        var updates: [Int: JSON] = [:]
        for (index, ref) in (references ?? []).enumerated() where ref.attachmentID == id {
            var record = ComposerReference.attachment(file)
            record["contextId"] = ref.record["contextId"]
            updates[index] = record
        }
        var caret = selection
        if !updates.isEmpty {
            guard let moved = next.replaceReferences(updates, selection: selection),
                  let records = next.message.context?["records"].array, updates.values.allSatisfy(records.contains)
            else { throw ComposerAttachment.invalidReference }
            caret = moved
        }
        self = next
        return caret
    }

    mutating func attach(_ files: [ComposerAttachment], at insertion: AttachmentInsertion,
                         selection: NSRange) throws -> NSRange {
        let caption = message.hasPromptText
        let records = files.filter { caption || !$0.usesImageReference }.map(ComposerReference.attachment)
        var next = self
        var caret = Range(selection, in: text) == nil ? NSRange(location: text.utf16.count, length: 0) : selection
        if !records.isEmpty {
            let range = insertion.range(in: text)
            guard let span = Range(range, in: text),
                  !(references ?? []).contains(where: {
                      $0.range.location < range.location && range.location < NSMaxRange($0.range) ||
                      $0.range.location < NSMaxRange(range) && NSMaxRange(range) < NSMaxRange($0.range)
                  }) else { throw ComposerProblem("Place the cursor outside a reference or code block.") }
            var value = text[..<span.lowerBound].last?.isWhitespace == false ? " " : ""
            var added: [ComposerReference] = []
            for record in records {
                if !added.isEmpty { value += " " }
                guard let label = ComposerReference.label(record) else { throw ComposerAttachment.invalidReference }
                let position = NSRange(location: range.location + value.utf16.count, length: label.utf16.count)
                added.append(ComposerReference(range: position, record: record))
                value += label
            }
            if text[span.upperBound...].first?.isWhitespace != true { value += " " }
            next.replaceReferenceText(range, with: value)
            next.references = ((next.references ?? []) + added).sorted { $0.range.location < $1.range.location }
            let wire = next.message.wire
            guard let bound = wire.context?["records"].array, records.allSatisfy(bound.contains) else {
                throw ComposerProblem("Place the cursor outside a reference or code block.")
            }
            guard bound.count <= 200 else { throw ComposerProblem("Remove some references before sending.") }
            guard wire.text.utf16.count <= Self.maxInputLength else {
                throw ComposerProblem("Messages can contain up to 120,000 characters.")
            }
            caret = AttachmentInsertion.moving(caret, replacing: range, length: value.utf16.count)
        }
        next.attachments += files
        try ComposerAttachment.validate(next.attachments, existing: next.edit?.files ?? [])
        self = next
        return caret
    }
}

// A second Undo can move the same file to Redo before earlier cleanup runs.
// Keep it until the last undo entry and the last saved draft both let go.
@MainActor final class DraftUndoFiles {
    fileprivate static var holds: [UUID: Int] = [:]
    private let items: [ComposerAttachment]

    init(_ items: [ComposerAttachment]) {
        self.items = items
        for file in items { Self.holds[file.id, default: 0] += 1 }
    }

    deinit {
        guard !items.isEmpty else { return }
        Task { @MainActor [items] in
            for file in items {
                let count = Self.holds[file.id, default: 1] - 1
                Self.holds[file.id] = count == 0 ? nil : count
            }
            ComposerDrafts.removeUnused(items)
        }
    }
}

// Keep a draft, its queued replies and its delivery ID together. Moving a draft
// from a new conversation to a thread must also remove the old row atomically.
final class DraftStore: @unchecked Sendable {
    // After initialization all access to the connection runs on this queue.
    // An explicit Send or discard waits for older saves before it can commit.
    private let disk = DispatchQueue(label: "T3.drafts", qos: .userInitiated)
    private let db: OpaquePointer
    @MainActor private static var active: DraftStore?

    @MainActor static func open() throws -> DraftStore {
        if let active { return active }
        let store = try DraftStore(at: URL.applicationSupportDirectory.appending(path: "Drafts.sqlite"), defaults: .standard)
        active = store
        return store
    }

    init(at file: URL, defaults: UserDefaults) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FILEPROTECTION_COMPLETE
        guard sqlite3_open_v2(file.path, &handle, flags, nil) == SQLITE_OK, let handle else {
            sqlite3_close(handle)
            throw ComposerProblem("Couldn’t save")
        }
        db = handle
        try execute("PRAGMA secure_delete = ON")
        let prefix = "composer.draft."
        let prior = defaults.dictionaryRepresentation().filter { $0.key.hasPrefix(prefix) }
        let version = try statement("PRAGMA user_version") { query in
            try check(sqlite3_step(query), is: SQLITE_ROW)
            return sqlite3_column_int(query, 0)
        }
        if version == 0 {
            // Preferences can outlive a successful removal on disk. Import once,
            // even if a later update finds old queued sends in preferences again.
            try transaction {
                try execute("CREATE TABLE drafts (id TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID")
                for (key, value) in prior {
                    try set(String(key.dropFirst(prefix.count)), value as? Data ?? Data())
                }
                try execute("PRAGMA user_version = 1")
            }
        }
        guard version <= 1 else { throw ComposerProblem("Couldn’t save") }
        for key in prior.keys { defaults.removeObject(forKey: key) }
    }

    deinit { sqlite3_close(db) }

    private func check(_ result: Int32, is expected: Int32 = SQLITE_OK) throws {
        guard result == expected else { throw ComposerProblem("Couldn’t save") }
    }

    private func execute(_ sql: String) throws {
        try check(sqlite3_exec(db, sql, nil, nil, nil))
    }

    private func statement<T>(_ sql: String, _ work: (OpaquePointer) throws -> T) throws -> T {
        var query: OpaquePointer?
        try check(sqlite3_prepare_v2(db, sql, -1, &query, nil))
        guard let query else { throw ComposerProblem("Couldn’t save") }
        defer { sqlite3_finalize(query) }
        return try work(query)
    }

    private func transaction(_ work: () throws -> Void) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            try work()
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    func keys() throws -> Set<String> {
        try disk.sync {
            try statement("SELECT id FROM drafts") { query in
                var result: Set<String> = []
                while true {
                    let step = sqlite3_step(query)
                    if step == SQLITE_DONE { return result }
                    try check(step, is: SQLITE_ROW)
                    guard let text = sqlite3_column_text(query, 0) else { throw ComposerProblem("Couldn’t save") }
                    let count = Int(sqlite3_column_bytes(query, 0))
                    result.insert(String(decoding: UnsafeBufferPointer(start: text, count: count), as: UTF8.self))
                }
            }
        }
    }

    func read(_ key: String) throws -> Data? {
        try disk.sync {
            try statement("SELECT body FROM drafts WHERE id = ?") { query in
                try bind(key, to: query)
                let step = sqlite3_step(query)
                if step == SQLITE_DONE { return nil }
                try check(step, is: SQLITE_ROW)
                guard let bytes = sqlite3_column_blob(query, 0) else { return Data() }
                return Data(bytes: bytes, count: Int(sqlite3_column_bytes(query, 0)))
            }
        }
    }

    func write(_ changes: [String: Data?]) throws {
        try disk.sync { try apply(changes) }
    }

    func saveWhileTyping(_ drafts: [String: ComposerDraft], completion: @escaping @MainActor @Sendable (Bool) -> Void) {
        disk.async { [self] in
            let saved = (try? apply(Self.encode(drafts))) != nil
            DispatchQueue.main.async { completion(saved) }
        }
    }

    static func encode(_ drafts: [String: ComposerDraft]) throws -> [String: Data?] {
        try drafts.mapValues { $0 == ComposerDraft() ? nil : try JSONEncoder().encode($0) }
    }

    private func apply(_ changes: [String: Data?]) throws {
        try transaction {
            for (key, value) in changes { try set(key, value) }
        }
    }

    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    private func bind(_ key: String, to query: OpaquePointer) throws {
        try check(sqlite3_bind_text(query, 1, key, Int32(key.utf8.count), Self.transient))
    }

    private func set(_ key: String, _ value: Data?) throws {
        let sql = value == nil ? "DELETE FROM drafts WHERE id = ?" : "INSERT OR REPLACE INTO drafts VALUES (?, ?)"
        try statement(sql) { query in
            try bind(key, to: query)
            if let value {
                try value.withUnsafeBytes { bytes in
                    try check(sqlite3_bind_blob64(query, 2, bytes.baseAddress, UInt64(bytes.count), Self.transient))
                }
            }
            try check(sqlite3_step(query), is: SQLITE_DONE)
        }
    }
}

@MainActor enum ComposerDrafts {
    static let didPersist = Notification.Name("ComposerDrafts.didPersist")
    private final class Change {
        let draft: ComposerDraft
        init(_ draft: ComposerDraft) { self.draft = draft }
    }

    private static var changes: [String: Change] = [:]
    private static var flush: Task<Void, Never>?

    static func keys(startingWith start: String) throws -> [String] {
        let saved = try DraftStore.open().keys()
        return saved.union(changes.keys).filter { $0.hasPrefix(start) }
    }

    static func readIfValid(_ key: String) -> ComposerDraft? {
        try? read(key)
    }

    // Only a missing row means the editor may start with a blank draft.
    static func read(_ key: String) throws -> ComposerDraft {
        if let change = changes[key] { return change.draft }
        let bytes: Data?
        do { bytes = try DraftStore.open().read(key) }
        catch { throw ComposerProblem("Couldn’t load the draft.") }
        guard let bytes else { return .init() }
        var draft = try JSONDecoder().decode(ComposerDraft.self, from: bytes)
        if let old = draft.outbox, draft.queue.isEmpty {
            draft.outbox = nil
            draft.queue = [old]
            if old.attempt.message == draft.message { draft.acknowledge(old.attempt.message) }
        }
        return draft
    }

    static func save(_ draft: ComposerDraft, for key: String) {
        changes[key] = Change(draft)
        guard flush == nil else { return }
        flush = Task {
            try? await Task.sleep(for: .milliseconds(200))
            flush = nil
            guard !changes.isEmpty else { return }
            let batch = changes
            do {
                try DraftStore.open().saveWhileTyping(batch.mapValues(\.draft)) { saved in
                    // A newer edit, delivery or account removal can finish before this callback.
                    let current = batch.filter { changes[$0.key] === $0.value }.mapValues(\.draft)
                    if saved { didSave(current) }
                    else { ComposerViewController.failedToSave(current.keys) }
                }
            } catch {
                ComposerViewController.failedToSave(batch.mapValues(\.draft).keys)
            }
        }
    }

    @discardableResult
    static func persist() -> Bool { commit(changes.mapValues(\.draft)) }

    static func commit(_ drafts: [String: ComposerDraft]) -> Bool {
        guard !drafts.isEmpty else { return true }
        do {
            try DraftStore.open().write(DraftStore.encode(drafts))
        } catch {
            ComposerViewController.failedToSave(drafts.keys)
            return false
        }
        didSave(drafts)
        return true
    }

    private static func didSave(_ drafts: [String: ComposerDraft]) {
        guard !drafts.isEmpty else { return }
        for key in drafts.keys { changes[key] = nil }
        NotificationCenter.default.post(name: didPersist, object: drafts)
    }

    // Another draft or an unconfirmed send can still reference the same local file.
    static func unusedFiles(_ files: [ComposerAttachment], excluding key: String? = nil) -> [ComposerAttachment]? {
        guard !files.isEmpty else { return [] }
        var unused = Set(files.map(\.id)).subtracting(DraftUndoFiles.holds.keys)
        guard !unused.isEmpty else { return [] }
        // A failed save can leave a file referenced only by the last on-disk draft.
        guard persist() else { return nil }
        guard let saved = try? DraftStore.open().keys() else { return nil }
        for id in saved.union(changes.keys) where id != key {
            guard let saved = readIfValid(id) else { return nil }
            unused.subtract(saved.localFiles.map(\.id))
            if unused.isEmpty { return [] }
        }
        return files.filter { unused.contains($0.id) }
    }

    static func removeUnused(_ files: [ComposerAttachment]) {
        unusedFiles(files)?.forEach { $0.remove() }
    }

    @discardableResult
    static func remove(environmentID: String) -> Bool {
        guard let saved = try? DraftStore.open().keys() else { return false }
        var files: [ComposerAttachment] = []
        var cleared: [String: ComposerDraft] = [:]
        for id in saved.union(changes.keys) where id.hasPrefix(environmentID + "/") {
            files += readIfValid(id)?.localFiles ?? []
            cleared[id] = .init()
        }
        guard commit(cleared) else { return false }
        removeUnused(files)
        return true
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
