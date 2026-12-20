import SwiftUI

struct ThreadDetailView: View {
  @Environment(WatchSessionStore.self) private var store
  let threadKey: String

  var body: some View {
    if let thread = store.thread(id: threadKey) {
      ScrollView {
        VStack(alignment: .leading, spacing: 8) {
          Label(thread.status.label, systemImage: thread.status.symbol)
            .font(.caption)
            .foregroundStyle(thread.status.tint)
          Text(thread.displayTitle)
            .font(.headline)
          if !thread.projectTitle.isEmpty {
            Text(thread.projectTitle)
              .font(.caption)
              .foregroundStyle(.secondary)
          }
          if let preview = thread.preview, !preview.text.isEmpty {
            Divider()
            Text(preview.role == "user" ? "You" : "Agent")
              .font(.caption2)
              .foregroundStyle(.secondary)
            Text(preview.text)
              .font(.body)
          }
          if thread.status.needsPhone {
            Text("Open the thread on iPhone to answer.")
              .font(.footnote)
              .foregroundStyle(.secondary)
          }
          TextFieldLink(prompt: Text("Message the agent")) {
            Label("Reply", systemImage: "mic.fill")
              .frame(maxWidth: .infinity)
          } onSubmit: { text in
            store.sendReply(text, to: thread)
          }
          .padding(.top, 4)
          if let state = store.replyStates[thread.id] {
            ReplyStatus(state: state)
            if case .failed = state {
              Button("Retry") { store.retryReply(to: thread) }
            }
          }
        }
      }
      .navigationTitle(thread.projectTitle.isEmpty ? "Thread" : thread.projectTitle)
    } else {
      ContentUnavailableView(
        "Thread unavailable",
        systemImage: "tray",
        description: Text("It was settled, archived or snoozed.")
      )
    }
  }
}

private struct ReplyStatus: View {
  let state: WatchSessionStore.ReplyState

  var body: some View {
    switch state {
    case .sending:
      Label("Sending…", systemImage: "arrow.up.circle")
        .font(.footnote)
        .foregroundStyle(.secondary)
    case .sent:
      Label("Sent to iPhone", systemImage: "checkmark.circle.fill")
        .font(.footnote)
        .foregroundStyle(.green)
    case .queued:
      Label("Sends when iPhone connects", systemImage: "clock")
        .font(.footnote)
        .foregroundStyle(.secondary)
    case .failed(let message):
      Label(message, systemImage: "exclamationmark.triangle.fill")
        .font(.footnote)
        .foregroundStyle(.red)
    }
  }
}
