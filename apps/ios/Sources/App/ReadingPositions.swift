import Foundation

// Replacing the app can discard a swipe that is still in the preferences
// service's write buffer. Keep the eight tool bookmarks in one atomic file.
@MainActor
final class SavedToolPages {
    private static let disk = DispatchQueue(label: "T3.savedTools", qos: .userInitiated)
    private static var removed: [String: ContinuousClock.Instant] = [:]
    private let owner: WorkspaceCache.Owner
    private let legacyKey: String
    private lazy var bytes: Data? = load()

    init(_ environmentID: String) {
        owner = WorkspaceCache.Owner(environmentID)
        legacyKey = "openTool/" + environmentID
    }

    private nonisolated static func file(_ owner: WorkspaceCache.Owner) -> URL {
        URL.applicationSupportDirectory.appending(path: "ToolPages").appending(path: owner.directory)
    }

    private var valid: Bool {
        Self.removed[owner.directory].map { owner.opened > $0 } ?? true
    }

    private func load() -> Data? {
        // A replacement connection may open before the previous controller's last write.
        Self.disk.sync { [owner, legacyKey] in
            (try? Data(contentsOf: Self.file(owner))) ?? UserDefaults.standard.data(forKey: legacyKey)
        }
    }

    var data: Data? { valid ? bytes : nil }

    func save(_ value: Data) {
        guard valid, bytes != value else { return }
        bytes = value
        Self.disk.async { [owner, legacyKey] in
            let path = Self.file(owner)
            do {
                try FileManager.default.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
                try value.write(to: path, options: [.atomic, .completeFileProtection])
                if UserDefaults.standard.object(forKey: legacyKey) != nil {
                    UserDefaults.standard.removeObject(forKey: legacyKey)
                }
            } catch {
                // The device can lock between scrolling and saving. Leave the last complete page intact.
            }
        }
    }

    static func remove(_ environmentID: String) async throws {
        let owner = WorkspaceCache.Owner(environmentID)
        removed[owner.directory] = owner.opened
        UserDefaults.standard.removeObject(forKey: "openTool/" + environmentID)
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            disk.async {
                do { try FileManager.default.removeItem(at: file(owner)) }
                catch CocoaError.fileNoSuchFile {}
                catch { done.resume(throwing: error); return }
                done.resume()
            }
        }
    }
}

// Save IDs and offsets only. Limit storage even for machines with thousands of threads.
@MainActor
struct ReadingPositions {
    private struct Position: Codable {
        let thread: String
        let bookmark: TimelineViewController.Bookmark
    }

    private let key: String
    private var positions: [Position]
    private var searches: [(thread: String, state: TimelineFindSession.State)] = []

    init(environmentID: String) {
        key = "readingPositions/" + environmentID
        let data = UserDefaults.standard.data(forKey: key)
        positions = data.flatMap { try? PropertyListDecoder().decode([Position].self, from: $0) } ?? []
    }

    subscript(thread: String) -> TimelineViewController.Bookmark? {
        get { positions.first { $0.thread == thread }?.bookmark }
        set {
            guard self[thread] != newValue else { return }
            positions.removeAll { $0.thread == thread }
            if let newValue { positions.insert(Position(thread: thread, bookmark: newValue), at: 0) }
            if positions.count > 32 { positions.removeLast(positions.count - 32) }
            UserDefaults.standard.set(try? PropertyListEncoder().encode(positions), forKey: key)
        }
    }

    // A search can contain pasted private text. Keep it out of the encoded bookmarks.
    subscript(find thread: String) -> TimelineFindSession.State? {
        get { searches.first { $0.thread == thread }?.state }
        set {
            searches.removeAll { $0.thread == thread }
            guard let newValue, newValue.input.text.utf8.count <= 64 * 1024 else { return }
            searches.insert((thread, newValue), at: 0)
            if searches.count > 32 { searches.removeLast() }
        }
    }

    nonisolated static func remove(environmentID: String) {
        UserDefaults.standard.removeObject(forKey: "readingPositions/" + environmentID)
    }
}
