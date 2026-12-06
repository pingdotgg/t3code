import CryptoKit
import Darwin
import Foundation

actor FileEdits {
    static let maximumBytes = 1024 * 1024
    static let shared = FileEdits(root: URL.applicationSupportDirectory.appending(path: "FileEdits"))
    static let didChange = Notification.Name("FileEdits.didChange")
    static let protectionChanged = Notification.Name("FileEdits.protectionChanged")

    struct OriginalProtected: LocalizedError {
        var errorDescription: String? {
            String(localized: "This app can only save new copies here. To allow replacements, turn off Save copies only in the filename menu.")
        }
    }

    // The same checkout can appear in several conversations on one machine.
    static func copiesOnly(environment: String, cwd: String) -> Bool {
        UserDefaults.standard.stringArray(forKey: "copyOnly/" + digest(environment))?.contains(digest(cwd)) == true
    }

    static func checkWrite(_ payload: JSON, environment: String) throws {
        guard let cwd = payload["cwd"].string else { throw WorkspaceError.unavailable }
        guard copiesOnly(environment: environment, cwd: cwd) else { return }
        guard payload["create"]["contents"].string != nil, payload.object?["contents"] == nil,
              payload.object?["repair"] == nil else { throw OriginalProtected() }
    }

    @MainActor static func setCopiesOnly(_ enabled: Bool, environment: String, cwd: String) {
        let key = "copyOnly/" + digest(environment)
        var folders = Set(UserDefaults.standard.stringArray(forKey: key) ?? [])
        if enabled { folders.insert(digest(cwd)) } else { folders.remove(digest(cwd)) }
        UserDefaults.standard.set(Array(folders), forKey: key)
        NotificationCenter.default.post(name: protectionChanged, object: nil)
    }

    struct BackupLimitReached: Error {}

    struct Key: Sendable {
        let machine: String
        var file: String { canonical.file }
        fileprivate let cwd: String
        fileprivate let requested: Entry
        fileprivate let canonical: Entry
        fileprivate var stored: Entry?
        fileprivate let opened = ContinuousClock.now

        init(environment: String, cwd: String, path: String) {
            machine = digest(environment)
            self.cwd = cwd
            // Older drafts removed "." but kept ".." in their names.
            let relative = path.split(separator: "/").filter { $0 != "." }.joined(separator: "/")
            let spelling = WorkspaceFiles.isAbsolute(path) || WorkspaceFiles.isAbsolute(relative) ? path : relative
            requested = Entry(file: digest(cwd + "\0" + spelling), path: spelling)
            if let resolved = requested.resolved, !resolved.utf8.elementsEqual(spelling.utf8) {
                canonical = Entry(file: digest(cwd + "\0" + resolved), path: resolved)
            } else {
                canonical = requested
            }
        }

        func path(in environment: String, cwd: String) -> String? {
            let entry = stored ?? canonical
            guard machine == digest(environment), entry.resolved(in: cwd) != nil else { return nil }
            return entry.path
        }
    }

    struct Draft: Codable, Sendable {
        private(set) var baseline: String
        var text: String
        // An offline export can outlive the document that supplied the encoding.
        var hasBOM: Bool?
        var position: SourcePosition?
        private(set) var backup: Data?
        private(set) var textBackup: Data?
        private(set) var repairBackup: Data?
        private(set) var previousBackups: [Data]?
        fileprivate var path: String?

        // Value copies share a revision until one changes its recovery bytes.
        fileprivate var revision = UUID()
        private enum CodingKeys: String, CodingKey {
            case baseline, text, hasBOM, position, backup, textBackup, repairBackup, previousBackups, path
        }

        fileprivate mutating func takeCopies() -> Copies {
            let copies = Copies(backup: backup, textBackup: textBackup, repairBackup: repairBackup,
                                previousBackups: previousBackups)
            backup = nil
            textBackup = nil
            repairBackup = nil
            previousBackups = nil
            return copies
        }

        init(original: String, text: String) {
            baseline = digest(original)
            self.text = text
        }

        func matches(_ original: String) -> Bool { baseline == digest(original) }

        mutating func merge(_ merged: String, against original: String) {
            baseline = digest(original)
            text = merged
        }

        // A reply confirms the submitted version. Typing and Undo can change
        // the live draft while the request is in flight.
        mutating func confirm(_ saved: WorkspaceDocument, keepingCopies: Bool) {
            baseline = digest(saved.text)
            hasBOM = saved.writes.hasBOM
            if !keepingCopies, backup != nil {
                _ = takeCopies()
                revision = UUID()
            }
        }

        mutating func clearPreviousBackups() {
            revision = UUID()
            previousBackups = nil
        }

        private func hasCurrentBackup(_ bytes: Data) -> Bool {
            bytes == backup || bytes == textBackup || bytes == repairBackup
        }

        func needsBackupSpace(for bytes: Data, repairing: Bool) -> Bool {
            guard let previousBackups, previousBackups.count >= 8,
                  (repairing ? repairBackup : textBackup) != nil else { return false }
            return !hasCurrentBackup(bytes) && !previousBackups.contains(bytes)
        }

        mutating func keepBackup(_ bytes: Data, repairing: Bool) throws -> Bool {
            guard !needsBackupSpace(for: bytes, repairing: repairing) else { throw BackupLimitReached() }
            if hasCurrentBackup(bytes) { return false }
            revision = UUID()
            guard backup != nil else {
                backup = bytes
                return true
            }
            // A refused write can still displace the only copy of a host edit.
            // If an earlier version returns, reuse its slot for the displaced bytes.
            var earlier = previousBackups ?? []
            earlier.removeAll { $0 == bytes }
            if let previous = repairing ? repairBackup : textBackup { earlier.append(previous) }
            previousBackups = earlier.isEmpty ? nil : earlier
            if repairing { repairBackup = bytes }
            else { textBackup = bytes }
            return true
        }

        func needsRecovery(against document: WorkspaceDocument?) -> Bool {
            backup != nil || document?.contains(self) != true
        }

        func saveIssue(retainingBOM: Bool) -> String? {
            let bom = WorkspaceDocument.bom
            let extra = retainingBOM && !text.utf8.starts(with: bom) ? bom.count : 0
            if text.utf8.count + extra > FileEdits.maximumBytes {
                return String(localized: "This file would exceed the 1 MiB limit.")
            }
            if text.utf8.contains(0) { return String(localized: "This draft contains a NUL byte.") }
            return nil
        }
    }

    fileprivate struct Entry: Sendable {
        let file: String
        let path: String

        // The host resolves relative paths before it follows links. A backslash
        // can be a separator or part of a name, so keep mixed paths distinct.
        var resolved: String? {
            guard !WorkspaceFiles.isAbsolute(path) else { return nil }
            var parts: [Substring] = []
            for part in path.split(separator: "/") {
                if part == ".." {
                    guard parts.popLast() != nil else { return nil }
                } else if part != "." {
                    parts.append(part)
                }
            }
            guard !parts.isEmpty else { return nil }
            let result = parts.joined(separator: "/")
            return path.contains("\\") || WorkspaceFiles.isAbsolute(result) ? path : result
        }

        func resolved(in cwd: String) -> String? {
            digest(cwd + "\0" + path) == file ? resolved : nil
        }
    }

    fileprivate struct Copies: Encodable {
        let backup: Data?
        let textBackup: Data?
        let repairBackup: Data?
        let previousBackups: [Data]?
    }

    private struct Prefix {
        let revision: UUID
        let count: Int
        let digest: SHA256.Digest
    }

    private var prefixes: [URL: Prefix] = [:]
    private let root: URL
    private var removed: [String: ContinuousClock.Instant] = [:]
    private var recent: [String: [Entry]] = [:]
    private var prepared: Set<String> = []

    init(root: URL) { self.root = root }

    private func folder(_ key: Key) -> URL? {
        if let cutoff = removed[key.machine], key.opened <= cutoff { return nil }
        return root.appending(path: key.machine)
    }

    private func existing(_ key: Key, in folder: URL) -> Entry? {
        // Prefer the exact old spelling when both paths already have drafts.
        if key.requested.file != key.file,
           FileManager.default.fileExists(atPath: folder.appending(path: key.requested.file).path) {
            return key.requested
        }
        if FileManager.default.fileExists(atPath: folder.appending(path: key.file).path) { return key.canonical }
        return entries(key.machine).first {
            $0.path.contains("..") && $0.resolved(in: key.cwd)?.utf8.elementsEqual(key.canonical.path.utf8) == true
        }
    }

    func contains(_ key: Key) -> Bool {
        guard let folder = folder(key) else { return false }
        return existing(key, in: folder) != nil
    }

    // Pin the editor to one copy. Undo can delete it and typing can recreate it
    // while another draft for this file still exists.
    func open(_ key: Key) async throws -> (Key, Draft?) {
        guard let folder = folder(key) else { throw WorkspaceError.unavailable }
        var key = key
        key.stored = existing(key, in: folder) ?? key.canonical
        return (key, try await read(key))
    }

    func read(_ key: Key) async throws -> Draft? {
        guard let folder = folder(key) else { return nil }
        let entry = key.stored ?? existing(key, in: folder) ?? key.canonical
        let file = folder.appending(path: entry.file)
        do {
            let draft = try JSONDecoder().decode(Draft.self, from: Data(contentsOf: file))
            // Older drafts only stored a hash. Opening the file gives us its path again.
            if draft.path == nil { try? await save(draft, for: key) }
            return draft
        } catch CocoaError.fileReadNoSuchFile { return nil }
    }

    func paths(environment: String, cwd: String) -> [String] {
        entries(Self.digest(environment)).compactMap { $0.resolved(in: cwd) != nil ? $0.path : nil }
    }

    // Only the protected drafts contain paths on disk. Keep their names in memory
    // so opening another chat or typing in the editor does not reread every file.
    private func entries(_ machine: String) -> [Entry] {
        if let cached = recent[machine] { return cached }
        let folder = root.appending(path: machine)
        let files: [URL]
        do {
            files = try FileManager.default.contentsOfDirectory(
                at: folder, includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey],
                options: .skipsHiddenFiles)
        } catch CocoaError.fileReadNoSuchFile {
            recent[machine] = []
            return []
        } catch { return [] }
        var readable = true
        var found: [(date: Date, entry: Entry)] = []
        for file in files {
            guard let values = try? file.resourceValues(forKeys: [.contentModificationDateKey, .isRegularFileKey]),
                  values.isRegularFile == true else { continue }
            guard let data = try? Data(contentsOf: file) else { readable = false; continue }
            guard let path = (try? JSONDecoder().decode(Draft.self, from: data))?.path else { continue }
            found.append((values.contentModificationDate ?? .distantPast, Entry(file: file.lastPathComponent, path: path)))
        }
        let entries = found.sorted { $0.date > $1.date }.map(\.entry)
        if readable { recent[machine] = entries }
        return entries
    }

    func save(_ draft: Draft?, for key: Key) async throws {
        try Task.checkCancellation()
        guard var folder = folder(key) else { throw WorkspaceError.unavailable }
        let entry = key.stored ?? existing(key, in: folder) ?? key.canonical
        let file = folder.appending(path: entry.file)
        // A terminated process can leave one unpublished clone in this machine's directory.
        let staging = folder.appending(path: ".pending")
        guard var draft else {
            try delete(staging)
            try delete(file)
            prefixes[file] = nil
            recent[key.machine]?.removeAll { $0.file == entry.file }
            // The editor can close as soon as save returns. Drop its cached recovery path first.
            var key = key
            key.stored = entry
            await Self.changed(removing: key)
            return
        }
        if !prepared.contains(key.machine) {
            try delete(staging)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try folder.setResourceValues(values)
            prepared.insert(key.machine)
        }
        draft.path = entry.path
        try write(draft, to: file, staging: staging)
        guard recent[key.machine]?.first?.file != entry.file else { return }
        recent[key.machine]?.removeAll { $0.file == entry.file }
        recent[key.machine]?.insert(entry, at: 0)
        await Self.changed()
    }

    private func write(_ draft: Draft, to file: URL, staging: URL) throws {
        let encoder = JSONEncoder()
        guard draft.backup != nil else {
            try encoder.encode(draft).write(to: file, options: [.atomic, .completeFileProtection])
            prefixes[file] = nil
            return
        }

        // Join two nonempty JSON objects at their braces. Older builds read the same keys.
        var body = draft
        let copies = body.takeCopies()
        var tail = try encoder.encode(body)
        tail[0] = 0x2c // comma
        if let prefix = prefixes[file], prefix.revision == draft.revision,
           try updateClone(file, staging: staging, prefix: prefix, tail: tail) { return }

        try delete(staging)
        var data = try encoder.encode(copies)
        data.removeLast()
        let prefix = Prefix(revision: draft.revision, count: data.count, digest: SHA256.hash(data: data))
        data.append(tail)
        try data.write(to: file, options: [.atomic, .completeFileProtection])
        prefixes[file] = prefix
    }

    private func updateClone(_ file: URL, staging: URL, prefix: Prefix, tail: Data) throws -> Bool {
        let manager = FileManager.default
        do {
            try manager.createDirectory(at: staging, withIntermediateDirectories: false,
                                        attributes: [.protectionKey: FileProtectionType.complete])
        } catch { return false }
        defer { try? manager.removeItem(at: staging) }
        let copy = staging.appending(path: "draft")
        #if os(iOS) && !targetEnvironment(simulator)
        func protected(_ url: URL) -> Bool {
            let attributes = try? manager.attributesOfItem(atPath: url.path)
            return attributes?[.protectionKey] as? FileProtectionType == .complete
        }
        guard protected(file), protected(staging) else { return false }
        #endif
        guard clonefile(file.path, copy.path, 0) == 0 else { return false }
        #if os(iOS) && !targetEnvironment(simulator)
        guard protected(copy) else { return false }
        #endif
        // A missing or altered prefix must be rebuilt from the editor's recovery bytes.
        let bytes = try Data(contentsOf: copy, options: .mappedIfSafe)
        guard SHA256.hash(data: bytes.prefix(prefix.count)) == prefix.digest else { return false }
        let handle = try FileHandle(forWritingTo: copy)
        do {
            try handle.seek(toOffset: UInt64(prefix.count))
            try handle.write(contentsOf: tail)
            try handle.truncate(atOffset: UInt64(prefix.count + tail.count))
            try handle.close()
        } catch {
            try? handle.close()
            throw error
        }
        guard rename(copy.path, file.path) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        return true
    }

    func remove(environment: String) async throws {
        let machine = Self.digest(environment)
        UserDefaults.standard.removeObject(forKey: "copyOnly/" + machine)
        // An editor can outlive its account while a write is in flight.
        removed[machine] = .now
        prepared.remove(machine)
        prefixes.removeAll()
        try delete(root.appending(path: machine))
        recent[machine] = nil
        await Self.changed()
    }

    @MainActor private static func changed(removing key: Key? = nil) {
        NotificationCenter.default.post(name: didChange, object: key)
    }

    private func delete(_ file: URL) throws {
        do { try FileManager.default.removeItem(at: file) }
        catch CocoaError.fileNoSuchFile {}
    }

    private static func digest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
