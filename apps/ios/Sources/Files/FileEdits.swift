import CryptoKit
import Darwin
import Foundation

// Missing checkout data means an older host. A failed lookup must never select that write path.
enum FileCheckout: Codable, Sendable, Equatable {
    case plain, unavailable
    case git(repository: String, branch: String?)

    init(_ value: JSON) {
        if value == "plain" { self = .plain; return }
        guard let repository = value["repository"].string, repository.utf8.count == 64,
              repository.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let branch = value.object?["branch"], branch == .null || branch.string?.isEmpty == false
        else { self = .unavailable; return }
        self = .git(repository: repository, branch: branch.string)
    }

    var json: JSON {
        switch self {
        case .plain: "plain"
        case .unavailable: "unavailable"
        case let .git(repository, branch): ["repository": .string(repository), "branch": branch.map(JSON.string) ?? .null]
        }
    }

    init(from decoder: Decoder) throws { self.init(try JSON(from: decoder)) }
    func encode(to encoder: Encoder) throws { try json.encode(to: encoder) }

    static func == (lhs: Self, rhs: Self) -> Bool {
        switch (lhs, rhs) {
        case (.plain, .plain), (.unavailable, .unavailable): true
        case let (.git(a, first), .git(b, second)):
            // Git can distinguish Unicode spellings that Swift treats as equal.
            a == b && (first ?? "").utf8.elementsEqual((second ?? "").utf8)
        default: false
        }
    }

    var name: String {
        switch self {
        case .plain: String(localized: "No repository")
        case .unavailable: String(localized: "Unknown")
        case let .git(_, branch): branch.map(visibleApprovalText) ?? String(localized: "Detached HEAD")
        }
    }
}

actor FileEdits {
    static let maximumBytes = 1024 * 1024
    static let shared = FileEdits(root: URL.applicationSupportDirectory.appending(path: "FileEdits"))
    static let didChange = Notification.Name("FileEdits.didChange")
    static let protectionChanged = Notification.Name("FileEdits.protectionChanged")

    struct OriginalProtected: LocalizedError {
        var errorDescription: String? {
            String(localized: "The original is protected. Open Save Options in the filename menu.")
        }
    }

    enum SavePolicy: Equatable {
        case checked, copies, replace, protectedFolder(String), unsupported
    }

    private static func choices(_ machine: String) -> [String: Bool] {
        if let saved = UserDefaults.standard.dictionary(forKey: "fileReplacement/" + machine) as? [String: Bool] {
            return saved
        }
        // Earlier versions stored only explicit protection. Keep those folders
        // on copies only when the default becomes a checked save.
        let protected = UserDefaults.standard.stringArray(forKey: "copyOnly/" + machine) ?? []
        return Dictionary(uniqueKeysWithValues: Set(protected).map { ($0, false) })
    }

    static func savePolicy(environment: String, cwd: String, path: String) -> SavePolicy {
        let choices = choices(digest(environment))
        guard let root = CheckoutPath.root(cwd), let folders = CheckoutPath.folders(for: path, in: cwd) else {
            return .unsupported
        }
        guard !choices.isEmpty else { return .checked }
        func protected(_ folder: String) -> Bool {
            CheckoutPath.spellings(folder).contains { choices[digest($0)] == false }
        }
        if choices[digest(cwd)] == false || protected(root) { return .copies }
        // A parent project can also reach a protected subfolder from Changes.
        if let folder = folders.first(where: protected) { return .protectedFolder(folder) }
        return choices[digest(cwd)] == true ? .replace : .checked
    }

    static func checkWrite(_ payload: JSON, environment: String, savingOnce: Key? = nil) throws {
        guard let cwd = payload["cwd"].string, let path = payload["relativePath"].string else {
            throw WorkspaceError.unavailable
        }
        // A host that only knows the older write shapes must reject every replacement.
        guard payload.object?["contents"] == nil, payload.object?["repair"] == nil,
              payload.object?["expectedContentSha256"] == nil else { throw OriginalProtected() }
        let create = payload.object?["create"]
        guard create == nil || payload.object?["exchange"] == nil else { throw OriginalProtected() }
        let request = create ?? payload["exchange"]
        let update: JSON
        if create != nil && request.object?["checkout"] == nil {
            update = request
        } else {
            guard FileCheckout(request["checkout"]) != .unavailable, request.object?["contents"] == nil,
                  request.object?["expectedContentSha256"] == nil, request.object?["repair"] == nil,
                  request.object?[create == nil ? "update" : "whenIdle"] == nil else { throw OriginalProtected() }
            update = request[create == nil ? "whenIdle" : "update"]
        }
        guard update.object?["checkout"] == nil, update.object?["update"] == nil,
              update.object?["whenIdle"] == nil else { throw OriginalProtected() }
        if create != nil {
            guard update["contents"].string != nil, update.object?["repair"] == nil,
                  update.object?["expectedContentSha256"] == nil else { throw OriginalProtected() }
            return
        }
        let write = update.object?["repair"] == nil && update["contents"].string != nil &&
            update["expectedContentSha256"].string != nil
        let repair = update.object?["contents"] == nil && update.object?["expectedContentSha256"] == nil &&
            update["repair"]["contents"].string != nil && update["repair"]["expectedBytesSha256"].string != nil
        let policy = savePolicy(environment: environment, cwd: cwd, path: path)
        if let savingOnce {
            let target = Key(environment: environment, cwd: cwd, path: path)
            guard policy == .checked || policy == .replace, target.machine == savingOnce.machine,
                  target.file == savingOnce.file, write else { throw OriginalProtected() }
        } else {
            guard policy == .replace, write || repair else { throw OriginalProtected() }
        }
    }

    @MainActor static func setSavePolicy(_ policy: SavePolicy, environment: String, cwd: String) {
        let machine = digest(environment)
        var saved = choices(machine)
        let root = CheckoutPath.root(cwd) ?? cwd
        saved[digest(cwd)] = nil
        for spelling in CheckoutPath.spellings(root) { saved[digest(spelling)] = nil }
        switch policy {
        case .checked: break
        case .copies: saved[digest(root)] = false
        case .replace: saved[digest(cwd)] = true
        case .protectedFolder, .unsupported: return
        }
        UserDefaults.standard.set(saved, forKey: "fileReplacement/" + machine)
        UserDefaults.standard.removeObject(forKey: "copyOnly/" + machine)
        NotificationCenter.default.post(name: protectionChanged, object: nil)
    }

    struct BackupLimitReached: Error {}

    struct Key: Sendable {
        let machine: String
        var file: String { canonical.file }
        let identity: String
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
            requested = Entry(cwd: cwd, path: spelling)
            if let resolved = requested.resolved, !resolved.utf8.elementsEqual(spelling.utf8) {
                canonical = Entry(cwd: cwd, path: resolved)
            } else {
                canonical = requested
            }
            identity = CheckoutPath(cwd, path: canonical.path).map { digest($0.name) } ?? canonical.file
        }

        func path(in environment: String, cwd: String) -> String? {
            guard machine == digest(environment) else { return nil }
            return (stored ?? canonical).path(in: cwd)
        }
    }

    struct Draft: Codable, Sendable {
        private(set) var baseline: String
        var text: String
        // An offline export can outlive the document that supplied the encoding.
        var hasBOM: Bool?
        var checkout: FileCheckout?
        var position: SourcePosition?
        private(set) var backup: Data?
        private(set) var textBackup: Data?
        private(set) var repairBackup: Data?
        private(set) var previousBackups: [Data]?
        fileprivate var path: String?
        fileprivate var cwd: String?

        // Value copies share a revision until one changes its recovery bytes.
        fileprivate var revision = UUID()
        private enum CodingKeys: String, CodingKey {
            case baseline, text, hasBOM, checkout, position, backup, textBackup, repairBackup, previousBackups, path, cwd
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

        init(original: String, text: String, checkout: FileCheckout? = nil) {
            self.checkout = checkout
            baseline = digest(original)
            self.text = text
        }

        func matches(_ original: String) -> Bool { baseline == digest(original) }

        func exchange(_ update: JSON) -> JSON {
            ["checkout": checkout?.json ?? .null, "whenIdle": update]
        }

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
        let cwd: String?

        init(cwd: String, path: String) {
            self.init(cwd: cwd, path: path, file: digest(cwd + "\0" + path))
        }

        init(cwd: String?, path: String, file: String) {
            self.cwd = cwd
            self.path = path
            self.file = file
        }

        // The host resolves relative paths before it follows links. A backslash
        // can be a separator or part of a name, so keep mixed paths distinct.
        var resolved: String? {
            guard !WorkspaceFiles.isAbsolute(path) else { return nil }
            var parts: [String] = []
            for part in path.unicodeScalars.split(separator: "/").map(String.init) {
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

        func located(in roots: [String]) -> Entry? {
            if cwd != nil { return self }
            guard let root = roots.first(where: { digest($0 + "\0" + path) == file }) else { return nil }
            return Entry(cwd: root, path: path, file: file)
        }

        func path(in checkout: String) -> String? {
            guard let cwd, resolved != nil else { return nil }
            if cwd.utf8.elementsEqual(checkout.utf8) { return path }
            return CheckoutPath.relative(path, from: cwd, in: checkout)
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
        return matches(key, in: folder).first
    }

    private func matches(_ key: Key, in folder: URL) -> [Entry] {
        let target = CheckoutPath(key.cwd, path: key.canonical.path)
        let splits = target?.splits ?? []
        let roots = [key.cwd] + splits.map(\.cwd)
        var matches = [key.requested, key.canonical]
        matches += splits.map { Entry(cwd: $0.cwd, path: $0.path) }
        // Also include drafts that kept a ".." spelling or a nonstandard root.
        for entry in entries(key.machine) {
            guard let entry = entry.located(in: roots), let cwd = entry.cwd else { continue }
            if cwd.utf8.elementsEqual(key.cwd.utf8) {
                guard entry.resolved?.utf8.elementsEqual(key.canonical.path.utf8) == true else { continue }
            } else {
                guard let target, let other = CheckoutPath(cwd, path: entry.path),
                      target.name.utf8.elementsEqual(other.name.utf8) else { continue }
            }
            matches.append(entry)
        }
        var seen = Set<String>()
        return matches.filter {
            seen.insert($0.file).inserted && FileManager.default.fileExists(atPath: folder.appending(path: $0.file).path)
        }
    }

    func versions(_ key: Key) -> [(cwd: String, path: String, key: Key)] {
        guard let folder = folder(key) else { return [] }
        return matches(key, in: folder).compactMap { entry in
            guard let cwd = entry.cwd else { return nil }
            var pinned = key
            pinned.stored = entry
            return (cwd, entry.path, pinned)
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
            // Opening an old draft identifies its root for future listings from either checkout.
            if !key.cwd.isEmpty, draft.path == nil || draft.cwd == nil {
                var pinned = key
                pinned.stored = entry
                try? await save(draft, for: pinned)
            }
            return draft
        } catch CocoaError.fileReadNoSuchFile { return nil }
    }

    func recoveryKeys(environment: String) -> [(cwd: String, path: String, key: Key)] {
        entries(Self.digest(environment)).map { entry in
            // A legacy copy can be exported by its stored name even when its checkout is unknown.
            let cwd = entry.cwd ?? ""
            var key = Key(environment: environment, cwd: cwd, path: entry.path)
            key.stored = entry
            return (cwd, entry.path, key)
        }
    }

    func unsavedPath(environment: String, cwd: String) async -> String? {
        let roots = [cwd] + (CheckoutPath(cwd)?.roots ?? [])
        for entry in entries(Self.digest(environment)) {
            guard let location = entry.located(in: roots), let path = location.path(in: cwd) else { continue }
            var key = Key(environment: environment, cwd: location.cwd ?? cwd, path: location.path)
            key.stored = location
            // Successful writes can leave the original bytes available for recovery.
            guard let draft = try? await read(key), draft.backup != nil, draft.matches(draft.text) else { return path }
        }
        return nil
    }

    func paths(environment: String, cwd: String) -> [String] {
        let roots = [cwd] + (CheckoutPath(cwd)?.roots ?? [])
        var seen = Set<Data>()
        return entries(Self.digest(environment)).compactMap { entry in
            guard let path = entry.located(in: roots)?.path(in: cwd), seen.insert(Data(path.utf8)).inserted else { return nil }
            return path
        }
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
            guard let draft = try? JSONDecoder().decode(Draft.self, from: data), let path = draft.path else { continue }
            if let cwd = draft.cwd, Entry(cwd: cwd, path: path).file != file.lastPathComponent { continue }
            let entry = Entry(cwd: draft.cwd, path: path, file: file.lastPathComponent)
            found.append((values.contentModificationDate ?? .distantPast, entry))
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
        draft.cwd = entry.cwd
        try write(draft, to: file, staging: staging)
        guard recent[key.machine]?.first?.file != entry.file || recent[key.machine]?.first?.cwd == nil else { return }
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
        UserDefaults.standard.removeObject(forKey: "fileReplacement/" + machine)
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

// These are host paths. The phone's filesystem rules and Unicode equivalence
// cannot tell us whether two names refer to the same file on the host.
struct CheckoutPath {
    private let volume: String
    private var parts: [String] = []

    fileprivate init?(_ cwd: String, path: String? = nil) {
        let share = cwd.hasPrefix("\\\\") || cwd.hasPrefix("//")
        let drive = cwd.first?.isASCII == true && cwd.first?.isLetter == true &&
            (cwd.dropFirst().hasPrefix(":/") || cwd.dropFirst().hasPrefix(":\\"))
        let windows = share || drive
        func components(_ value: String) -> [String] {
            let name = windows ? value.replacingOccurrences(of: "\\", with: "/") : value
            return name.unicodeScalars.split(separator: "/").map(String.init)
        }
        var folders = components(cwd)
        if share {
            guard folders.count >= 2, folders.prefix(2).allSatisfy({ $0 != "." && $0 != ".." && $0 != "?" }) else { return nil }
            volume = "//" + folders.prefix(2).joined(separator: "/")
            folders.removeFirst(2)
        } else if drive {
            volume = folders.removeFirst() + "/"
        } else {
            guard cwd.unicodeScalars.first == "/", !cwd.unicodeScalars.contains("\\") else { return nil }
            volume = "/"
        }
        func append(_ names: [String], to parts: inout [String]) -> Bool {
            let floor = parts.count
            for name in names where name != "." {
                if name == ".." {
                    guard parts.count > floor else { return false }
                    parts.removeLast()
                } else {
                    guard !name.utf8.contains(0), !windows || !name.contains(":") else { return false }
                    parts.append(name)
                }
            }
            return true
        }
        guard append(folders, to: &parts) else { return nil }
        if let path {
            let count = parts.count
            guard !WorkspaceFiles.isAbsolute(path), path.unicodeScalars.first != "\\",
                  windows || !path.unicodeScalars.contains("\\"),
                  append(components(path), to: &parts), parts.count > count else { return nil }
        }
    }

    private func prefix(_ count: Int) -> String {
        if count == 0 { return volume }
        return volume + (volume.hasSuffix("/") ? "" : "/") + parts.prefix(count).joined(separator: "/")
    }

    fileprivate var name: String { prefix(parts.count) }

    static func root(_ cwd: String) -> String? { CheckoutPath(cwd)?.name }

    static func folderName(_ path: String) -> String {
        path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
    }

    // UIKit truncates menu subtitles at the end. Keep the checkout folder visible.
    static func menuPath(_ path: String) -> String {
        path.count > 36 ? "…/" + folderName(path) : path
    }

    static func clipboardPaths(_ path: String, in cwd: String) -> (full: String, relative: String?)? {
        let file = WorkspaceFiles.isAbsolute(path) ? CheckoutPath(path) : CheckoutPath(cwd, path: path)
        guard let file, !file.parts.isEmpty else { return nil }
        let windows = file.volume != "/"
        func native(_ name: String) -> String {
            windows ? name.replacingOccurrences(of: "/", with: "\\") : name
        }
        let full = native(file.name)
        guard let base = CheckoutPath(cwd), file.parts.count > base.parts.count else { return (full, nil) }
        let parent = file.prefix(base.parts.count)
        guard windows ? parent.caseInsensitiveCompare(base.name) == .orderedSame : parent.utf8.elementsEqual(base.name.utf8)
        else { return (full, nil) }
        return (full, native(file.parts.dropFirst(base.parts.count).joined(separator: "/")))
    }

    static func spellings(_ normalized: String) -> [String] {
        var names = [normalized]
        if !normalized.hasSuffix("/") { names.append(normalized + "/") }
        if !normalized.hasPrefix("/") || normalized.hasPrefix("//") {
            names += names.map { $0.replacingOccurrences(of: "/", with: "\\") }
        }
        return names
    }

    static func folders(for path: String, in cwd: String) -> [String]? {
        guard let file = CheckoutPath(cwd, path: path) else { return nil }
        return file.parts.indices.map(file.prefix)
    }

    static func relative(_ path: String, from root: String, in checkout: String) -> String? {
        guard let file = CheckoutPath(root, path: path), let base = CheckoutPath(checkout),
              file.parts.count > base.parts.count,
              file.prefix(base.parts.count).utf8.elementsEqual(base.name.utf8) else { return nil }
        let result = file.parts.dropFirst(base.parts.count).joined(separator: "/")
        return WorkspaceFiles.isAbsolute(result) ? nil : result
    }

    // An older draft's filename hashes its checkout and relative path separately.
    // Try each possible split, including native Windows checkout spellings.
    fileprivate var roots: [String] {
        (0...parts.count).flatMap { Self.spellings(prefix($0)) }
    }

    fileprivate var splits: [(cwd: String, path: String)] {
        parts.indices.flatMap { index -> [(String, String)] in
            let path = parts.dropFirst(index).joined(separator: "/")
            guard !WorkspaceFiles.isAbsolute(path) else { return [] }
            return Self.spellings(prefix(index)).map { ($0, path) }
        }
    }
}
