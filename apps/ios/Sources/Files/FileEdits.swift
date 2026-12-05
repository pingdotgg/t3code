import CryptoKit
import Foundation

actor FileEdits {
    static let shared = FileEdits(root: URL.applicationSupportDirectory.appending(path: "FileEdits"))
    static let didChange = Notification.Name("FileEdits.didChange")

    struct Key: Sendable {
        let machine: String
        let file: String
        fileprivate let path: String
        fileprivate let opened = ContinuousClock.now

        init(environment: String, cwd: String, path: String) {
            machine = digest(environment)
            // A reply can link to ./Sources/file while Files opens Sources/file.
            let relative = path.split(separator: "/").filter { $0 != "." }.joined(separator: "/")
            self.path = WorkspaceFiles.isAbsolute(path) ? path : relative
            file = digest(cwd + "\0" + relative)
        }

        func path(in environment: String, cwd: String) -> String? {
            guard machine == digest(environment), Entry(file: file, path: path).belongs(to: cwd) else { return nil }
            return path
        }
    }

    struct Draft: Codable, Sendable {
        private(set) var baseline: String
        var text: String
        var position: SourcePosition?
        private(set) var backup: Data?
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

        mutating func keepBackup(_ bytes: Data) {
            // A retry can see only part of the file after an interrupted write.
            if backup == nil { backup = bytes }
        }

        func needsRecovery(against document: WorkspaceDocument?) -> Bool {
            backup != nil || document?.contains(self) != true
        }

        func saveIssue(retainingBOM: Bool) -> String? {
            let bom = WorkspaceDocument.bom
            let extra = retainingBOM && !text.utf8.starts(with: bom) ? bom.count : 0
            if text.utf8.count + extra > 1024 * 1024 {
                return String(localized: "This file would exceed the 1 MiB limit.")
            }
            if text.utf8.contains(0) { return String(localized: "This draft contains a NUL byte.") }
            return nil
        }
    }

    private struct Entry {
        let file: String
        let path: String

        func belongs(to cwd: String) -> Bool {
            guard !WorkspaceFiles.isAbsolute(path), digest(cwd + "\0" + path) == file else { return false }
            // Markdown links can go up a directory and still stay inside this checkout.
            var depth = 0
            for part in path.split(separator: "/") {
                depth += part == ".." ? -1 : 1
                if depth < 0 { return false }
            }
            return depth > 0
        }
    }

    private let root: URL
    private var removed: [String: ContinuousClock.Instant] = [:]
    private var recent: [String: [Entry]] = [:]
    private var prepared: Set<String> = []

    init(root: URL) { self.root = root }

    private func url(_ key: Key) -> URL? {
        if let cutoff = removed[key.machine], key.opened <= cutoff { return nil }
        return root.appending(path: key.machine).appending(path: key.file)
    }

    func contains(_ key: Key) -> Bool {
        guard let file = url(key) else { return false }
        return FileManager.default.fileExists(atPath: file.path)
    }

    func read(_ key: Key) async throws -> Draft? {
        guard let file = url(key) else { return nil }
        do {
            let draft = try JSONDecoder().decode(Draft.self, from: Data(contentsOf: file))
            // Older drafts only stored a hash. Opening the file gives us its path again.
            if draft.path == nil { try? await save(draft, for: key) }
            return draft
        } catch CocoaError.fileReadNoSuchFile { return nil }
    }

    func paths(environment: String, cwd: String) -> [String] {
        entries(Self.digest(environment)).compactMap { $0.belongs(to: cwd) ? $0.path : nil }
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
        guard let file = url(key) else { throw WorkspaceError.unavailable }
        guard var draft else {
            try delete(file)
            recent[key.machine]?.removeAll { $0.file == key.file }
            // The editor can close as soon as save returns. Drop its cached recovery path first.
            await Self.changed(removing: key)
            return
        }
        var folder = file.deletingLastPathComponent()
        if !prepared.contains(key.machine) {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try folder.setResourceValues(values)
            prepared.insert(key.machine)
        }
        draft.path = key.path
        try JSONEncoder().encode(draft).write(to: file, options: [.atomic, .completeFileProtection])
        guard recent[key.machine]?.first?.file != key.file else { return }
        recent[key.machine]?.removeAll { $0.file == key.file }
        recent[key.machine]?.insert(Entry(file: key.file, path: key.path), at: 0)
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
