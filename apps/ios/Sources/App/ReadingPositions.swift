import Foundation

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
