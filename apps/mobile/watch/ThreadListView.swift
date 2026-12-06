import SwiftUI

struct ThreadListView: View {
  @Environment(WatchSessionStore.self) private var store

  var body: some View {
    NavigationStack {
      Group {
        if !store.hasSnapshot {
          ContentUnavailableView(
            "Open T3 Code on iPhone",
            systemImage: "iphone",
            description: Text("Your threads appear here once the iPhone app connects.")
          )
        } else if store.threads.isEmpty {
          ContentUnavailableView(
            "No active threads",
            systemImage: "checkmark.circle",
            description: Text("Threads that need you or are working show up here.")
          )
        } else {
          List {
            ForEach(store.threads) { thread in
              NavigationLink(value: thread.id) {
                ThreadRow(thread: thread)
              }
            }
          }
        }
      }
      .navigationTitle("T3 Code")
      .navigationDestination(for: String.self) { threadKey in
        ThreadDetailView(threadKey: threadKey)
      }
    }
  }
}

private struct ThreadRow: View {
  let thread: WatchThread

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Label(thread.status.label, systemImage: thread.status.symbol)
        .font(.caption2)
        .foregroundStyle(thread.status.tint)
      Text(thread.displayTitle)
        .font(.headline)
        .lineLimit(2)
      if !thread.projectTitle.isEmpty {
        Text(thread.projectTitle)
          .font(.caption)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
    }
    .padding(.vertical, 2)
  }
}
