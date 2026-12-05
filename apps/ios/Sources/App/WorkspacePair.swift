import Foundation

struct WorkspacePair: Codable, Equatable {
    enum Pane: String, Codable { case main, second }

    let mainMachine: String
    let mainThread: String
    let sideMachine: String
    let sideThread: String
    var lastUsed: Pane?

    private static let key = "openThreadPair"

    static func load(from defaults: UserDefaults) -> Self? {
        defaults.data(forKey: key).flatMap { try? PropertyListDecoder().decode(Self.self, from: $0) }
    }

    static func save(_ pair: Self?, in defaults: UserDefaults) {
        defaults.set(pair.flatMap { try? PropertyListEncoder().encode($0) }, forKey: key)
    }

    static func remove(environmentID: String, defaults: UserDefaults = .standard) {
        guard let pair = load(from: defaults), pair.mainMachine == environmentID || pair.sideMachine == environmentID else { return }
        defaults.removeObject(forKey: key)
    }
}
