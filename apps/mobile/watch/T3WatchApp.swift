import SwiftUI

@main
struct T3WatchApp: App {
  @State private var store = WatchSessionStore()

  var body: some Scene {
    WindowGroup {
      ThreadListView()
        .environment(store)
        .task { store.activate() }
    }
  }
}
