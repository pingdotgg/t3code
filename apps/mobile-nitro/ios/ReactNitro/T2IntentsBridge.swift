import AppIntents
import CoreSpotlight
import Foundation
import T2Platform

/// Connects the shared intents to the JS runtime and keeps Siri and Spotlight in step with the catalog.
enum T2IntentsBridge {
  private static var refresh: Task<Void, Never>?

  static func install() {
    T2IntentDispatch.handler = { request in
      do {
        return try await T2AppEvents.shared.dispatchIntent(request)
      } catch is T2AppEvents.IntentTimeout {
        throw T2IntentError.timedOut
      }
    }
    NotificationCenter.default.addObserver(
      forName: T2AppEvents.intentCatalogDidChange,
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
    T2AppShortcuts.updateAppShortcutParameters()
    if #available(iOS 18.0, *) {
      let threads = T2IntentCatalog.load().threads.map(ThreadEntity.init)
      try? await CSSearchableIndex.default().deleteAppEntities(ofType: ThreadEntity.self)
      try? await CSSearchableIndex.default().indexAppEntities(threads)
    }
  }
}
