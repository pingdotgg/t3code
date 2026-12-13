import Foundation

// Replacing the app can discard a swipe still in the preferences write buffer.
// Write each pane's recent bookmarks to an atomic file when scrolling stops.
@MainActor
final class SavedPages {
    enum Pane: String, CaseIterable, Sendable {
        case chat = "readingPositions"
        case tools = "openTool"

        nonisolated func file(_ owner: WorkspaceCache.Owner) -> URL {
            URL.applicationSupportDirectory.appending(path: self == .chat ? "ChatPages" : "ToolPages")
                .appending(path: owner.directory)
        }
    }

    private static let disk = DispatchQueue(label: "T3.savedPages", qos: .userInitiated)
    private static var removed: [String: ContinuousClock.Instant] = [:]
    private let owner: WorkspaceCache.Owner
    private let path: URL
    private let legacyKey: String
    private lazy var bytes: Data? = load()

    init(_ pane: Pane, _ environmentID: String) {
        owner = WorkspaceCache.Owner(environmentID)
        path = pane.file(owner)
        legacyKey = pane.rawValue + "/" + environmentID
    }

    fileprivate var valid: Bool {
        Self.removed[owner.directory].map { owner.opened > $0 } ?? true
    }

    private func load() -> Data? {
        // A replacement connection may open before the previous controller's last write.
        Self.disk.sync { [path, legacyKey] in
            (try? Data(contentsOf: path)) ?? UserDefaults.standard.data(forKey: legacyKey)
        }
    }

    var data: Data? { valid ? bytes : nil }

    func save(_ value: Data) {
        guard valid, bytes != value else { return }
        bytes = value
        Self.disk.async { [path, legacyKey] in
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
        let paths = Pane.allCases.map { pane in
            UserDefaults.standard.removeObject(forKey: pane.rawValue + "/" + environmentID)
            return pane.file(owner)
        }
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            disk.async {
                var failure: Error?
                for path in paths {
                    do { try FileManager.default.removeItem(at: path) }
                    catch CocoaError.fileNoSuchFile {}
                    catch { failure = error }
                }
                if let failure { done.resume(throwing: failure) }
                else { done.resume() }
            }
        }
    }
}

// Save IDs and offsets only. Limit storage even for machines with thousands of threads.
@MainActor
final class ReadingPositions {
    private struct Position: Codable {
        let thread: String
        let bookmark: TimelineViewController.Bookmark
    }

    private let pages: SavedPages
    private lazy var positions = pages.data.flatMap { try? PropertyListDecoder().decode([Position].self, from: $0) } ?? []
    private var searches: [(thread: String, state: TimelineFindSession.State)] = []

    init(environmentID: String) {
        pages = SavedPages(.chat, environmentID)
    }

    subscript(thread: String) -> TimelineViewController.Bookmark? {
        get { pages.valid ? positions.first { $0.thread == thread }?.bookmark : nil }
        set {
            guard self[thread] != newValue else { return }
            positions.removeAll { $0.thread == thread }
            if let newValue { positions.insert(Position(thread: thread, bookmark: newValue), at: 0) }
            if positions.count > 32 { positions.removeLast(positions.count - 32) }
            if let data = try? PropertyListEncoder().encode(positions) { pages.save(data) }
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
}
