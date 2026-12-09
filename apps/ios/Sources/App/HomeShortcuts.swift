import UIKit

@MainActor
enum HomeShortcuts {
    static let compose = "new-thread"

    static func update(environment: SavedEnvironment? = nil, thread: ThreadSummary? = nil, removing id: String? = nil) {
        let app = UIApplication.shared
        var recent = (app.shortcutItems ?? []).filter {
            guard let target = target($0) else { return false }
            return target.host != id && !(target.host == environment?.id && target.thread == thread?.id)
        }
        if let environment, let thread {
            let info = ["host": environment.id as NSString, "thread": thread.id as NSString]
            let shortcut = UIApplicationShortcutItem(type: "thread." + UUID().uuidString,
                localizedTitle: thread.title.isEmpty ? String(localized: "Untitled thread") : thread.title,
                localizedSubtitle: environment.name, icon: UIApplicationShortcutIcon(systemImageName: "bubble.left"), userInfo: info)
            recent.insert(shortcut, at: 0)
        }
        let new = UIApplicationShortcutItem(type: compose, localizedTitle: String(localized: "New thread"),
                                            localizedSubtitle: nil, icon: UIApplicationShortcutIcon(type: .compose))
        app.shortcutItems = [new] + recent.prefix(3)
    }

    static func removeThread(_ id: String, in environmentID: String) {
        UIApplication.shared.shortcutItems?.removeAll { item in
            guard let target = target(item) else { return false }
            return target.host == environmentID && target.thread == id
        }
    }

    static func target(_ item: UIApplicationShortcutItem) -> (host: String, thread: String)? {
        guard item.type.hasPrefix("thread."), let host = item.userInfo?["host"] as? String, !host.isEmpty,
              let thread = item.userInfo?["thread"] as? String, !thread.isEmpty else { return nil }
        return (host, thread)
    }
}
