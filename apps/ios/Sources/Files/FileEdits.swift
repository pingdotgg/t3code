import CryptoKit
import Foundation

actor FileEdits {
    static let shared = FileEdits(root: URL.applicationSupportDirectory.appending(path: "FileEdits"))

    struct Key: Sendable {
        fileprivate let machine: String
        fileprivate let file: String
        fileprivate let opened = ContinuousClock.now

        init(environment: String, cwd: String, path: String) {
            machine = digest(environment)
            // A reply can link to ./Sources/file while Files opens Sources/file.
            let relative = path.split(separator: "/").filter { $0 != "." }.joined(separator: "/")
            file = digest(cwd + "\0" + relative)
        }
    }

    struct Draft: Codable, Sendable {
        private let baseline: String
        var text: String

        init(original: String, text: String) {
            baseline = digest(original)
            self.text = text
        }

        func matches(_ original: String) -> Bool { baseline == digest(original) }
    }

    private let root: URL
    private var removed: [String: ContinuousClock.Instant] = [:]

    init(root: URL) { self.root = root }

    private func url(_ key: Key) -> URL? {
        if let cutoff = removed[key.machine], key.opened <= cutoff { return nil }
        return root.appending(path: key.machine).appending(path: key.file)
    }

    func contains(_ key: Key) -> Bool {
        guard let file = url(key) else { return false }
        return FileManager.default.fileExists(atPath: file.path)
    }

    func read(_ key: Key) throws -> Draft? {
        guard let file = url(key) else { return nil }
        do { return try JSONDecoder().decode(Draft.self, from: Data(contentsOf: file)) }
        catch CocoaError.fileReadNoSuchFile { return nil }
    }

    func save(_ draft: Draft?, for key: Key) throws {
        guard !Task.isCancelled, let file = url(key) else { return }
        guard let draft, !draft.matches(draft.text) else { return try delete(file) }
        var folder = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        try JSONEncoder().encode(draft).write(to: file, options: [.atomic, .completeFileProtection])
    }

    func remove(environment: String) throws {
        let machine = Self.digest(environment)
        // An editor can outlive its account while a write is in flight.
        removed[machine] = .now
        try delete(root.appending(path: machine))
    }

    private func delete(_ file: URL) throws {
        do { try FileManager.default.removeItem(at: file) }
        catch CocoaError.fileNoSuchFile {}
    }

    private static func digest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
