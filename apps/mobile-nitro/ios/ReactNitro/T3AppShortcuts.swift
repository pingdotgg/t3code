import AppIntents
import CoreSpotlight
import Foundation
import T3Platform

struct T3AppShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: SendMessageIntent(),
      phrases: [
        "Message my agent in \(.applicationName)",
        "Send \(\.$thread) a message in \(.applicationName)",
      ],
      shortTitle: "Message Agent",
      systemImageName: "paperplane"
    )
    AppShortcut(
      intent: NewChatIntent(),
      phrases: [
        "Start a chat in \(.applicationName)",
        "Start a chat in \(\.$project) with \(.applicationName)",
      ],
      shortTitle: "Start Chat",
      systemImageName: "square.and.pencil"
    )
    AppShortcut(
      intent: CheckAgentsIntent(),
      phrases: [
        "Check my agents in \(.applicationName)",
        "What are my agents doing in \(.applicationName)",
      ],
      shortTitle: "Check Agents",
      systemImageName: "circle.dashed"
    )
    AppShortcut(
      intent: RunScheduledTaskIntent(),
      phrases: ["Run \(\.$task) in \(.applicationName)"],
      shortTitle: "Run Task",
      systemImageName: "clock"
    )
  }
}

/// Connects the shared intents to the JS runtime and keeps Siri and Spotlight in step with the catalog.
enum T3IntentsBridge {
  private static var refresh: Task<Void, Never>?

  static func install() {
    T3IntentDispatch.handler = { request in
      do {
        return try await T3AppEvents.shared.dispatchIntent(request)
      } catch is T3AppEvents.IntentTimeout {
        throw T3IntentError.timedOut
      }
    }
    NotificationCenter.default.addObserver(
      forName: T3AppEvents.intentCatalogDidChange,
      object: nil,
      queue: .main
    ) { _ in
      MainActor.assumeIsolated {
        // One refresh at a time, so an older catalog never re-indexes after a newer one.
        refresh = Task { [previous = refresh] in
          await previous?.value
          await catalogDidChange()
        }
      }
    }
  }

  private static func catalogDidChange() async {
    T3AppShortcuts.updateAppShortcutParameters()
    if #available(iOS 18.0, *) {
      let threads = T3IntentCatalog.load().threads.map(ThreadEntity.init)
      try? await CSSearchableIndex.default().deleteAppEntities(ofType: ThreadEntity.self)
      try? await CSSearchableIndex.default().indexAppEntities(threads)
    }
  }
}
