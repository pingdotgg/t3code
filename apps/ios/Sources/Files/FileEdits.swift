import CryptoKit
import Foundation

actor FileEdits {
    static let maximumBytes = 1024 * 1024
    static let shared = FileEdits(root: URL.applicationSupportDirectory.appending(path: "FileEdits"))
    static let didChange = Notification.Name("FileEdits.didChange")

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
        var position: SourcePosition?
        private(set) var backup: Data?
        private(set) var textBackup: Data?
        private(set) var repairBackup: Data?
        fileprivate var path: String?

        init(original: String, text: String) {
            baseline = digest(original)
            self.text = text
        }

        func matches(_ original: String) -> Bool { baseline == digest(original) }

        mutating func merge(_ merged: String, against original: String) {
            baseline = digest(original)
            text = merged
        }

        func replacesBackup(with bytes: Data, repairing: Bool) -> Bool {
            guard let previous = repairing ? repairBackup : textBackup else { return false }
            return bytes != backup && bytes != previous
        }

        mutating func keepBackup(_ bytes: Data, repairing: Bool) -> Bool {
            // Keep the first copy. A failed repair must also leave the last text
            // version intact, since it can contain host edits made after that copy.
            if backup == bytes { return false }
            if backup == nil {
                backup = bytes
            } else if repairing {
                guard repairBackup != bytes else { return false }
                repairBackup = bytes
            } else {
                guard textBackup != bytes else { return false }
                textBackup = bytes
            }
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
        guard var draft else {
            try delete(file)
            recent[key.machine]?.removeAll { $0.file == entry.file }
            // The editor can close as soon as save returns. Drop its cached recovery path first.
            var key = key
            key.stored = entry
            await Self.changed(removing: key)
            return
        }
        if !prepared.contains(key.machine) {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try folder.setResourceValues(values)
            prepared.insert(key.machine)
        }
        draft.path = entry.path
        try JSONEncoder().encode(draft).write(to: file, options: [.atomic, .completeFileProtection])
        guard recent[key.machine]?.first?.file != entry.file else { return }
        recent[key.machine]?.removeAll { $0.file == entry.file }
        recent[key.machine]?.insert(entry, at: 0)
        await Self.changed()
    }

    func remove(environment: String) async throws {
        let machine = Self.digest(environment)
        // An editor can outlive its account while a write is in flight.
        removed[machine] = .now
        prepared.remove(machine)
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
