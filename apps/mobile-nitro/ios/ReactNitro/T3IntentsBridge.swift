import AppIntents
import CoreSpotlight
import Foundation
import T3Platform

/// Connects the shared intents to the JS runtime and keeps Siri and Spotlight in step with the catalog.
enum T3IntentsBridge {
  private static var refresh: Task<Void, Never>?
  private static var indexedThreads: [ThreadEntity]?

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
      // Spotlight gives the whole batch one priority. Only the picker uses recency order.
      let byID = threads.sorted { $0.id < $1.id }
      if let indexedThreads, indexedThreads.elementsEqual(byID, by: sameSpotlightRecord) { return }

      // Either operation can partially change the index. Retry after any failure.
      indexedThreads = nil
      let index = CSSearchableIndex.default()
      let deleted = (try? await index.deleteAppEntities(ofType: ThreadEntity.self)) != nil
      let indexed = (try? await index.indexAppEntities(threads)) != nil
      if deleted && indexed { indexedThreads = byID }
    }
  }

  private static func sameSpotlightRecord(_ lhs: ThreadEntity, _ rhs: ThreadEntity) -> Bool {
    lhs.environmentId.utf8.elementsEqual(rhs.environmentId.utf8)
      && lhs.threadId.utf8.elementsEqual(rhs.threadId.utf8)
      && lhs.title.utf8.elementsEqual(rhs.title.utf8)
      && lhs.detail.utf8.elementsEqual(rhs.detail.utf8)
  }
}
