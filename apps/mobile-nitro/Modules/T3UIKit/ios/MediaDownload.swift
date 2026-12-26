public import Foundation

/// Downloads videos to save in a background URLSession: it keeps going while iOS suspends the app,
/// then wakes the app to finish the save. `AppDelegate` passes that wake-up to `handleEvents`.
public final class T3MediaDownload: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
  public static let shared = T3MediaDownload()
  private static let identifier = "\(Bundle.main.bundleIdentifier ?? "T3UIKit").media-download"

  private let lock = NSLock()
  private var session: URLSession?
  private var waiting: [Int: CheckedContinuation<(URL, URLResponse), Error>] = [:]
  private var files: [Int: URL] = [:]
  /// Downloads handed to a save that has not called `endProcessing()` yet.
  private var processing = 0
  private var eventsFinished = false
  private var systemCompletions: [() -> Void] = []

  /// Returns false for another session's events.
  public func handleEvents(for identifier: String, completionHandler: @escaping () -> Void) -> Bool {
    guard identifier == Self.identifier else { return false }
    lock.withLock {
      // iOS can deliver a wake-up's events before this call, so they may have finished already.
      // With an earlier wake-up still waiting, that finish was the earlier one's.
      if !systemCompletions.isEmpty { eventsFinished = false }
      systemCompletions.append(completionHandler)
    }
    // After a relaunch this creates the session, so its events come after the handler is stored.
    _ = activeSession()
    completeIfIdle()
    return true
  }

  /// The file is the caller's to delete. Call `endProcessing()` once done with it.
  func download(_ url: URL) async throws -> (URL, URLResponse) {
    let session = activeSession()
    return try await withCheckedThrowingContinuation { continuation in
      let task = session.downloadTask(with: url)
      lock.withLock {
        waiting[task.taskIdentifier] = continuation
        // A finish no wake-up has claimed says nothing about this download.
        if systemCompletions.isEmpty { eventsFinished = false }
      }
      task.resume()
    }
  }

  func endProcessing() {
    lock.withLock { processing -= 1 }
    completeIfIdle()
  }

  public func urlSession(
    _ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL
  ) {
    // The system deletes `location` when this returns.
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    guard (try? FileManager.default.moveItem(at: location, to: file)) != nil else { return }
    lock.withLock { files[downloadTask.taskIdentifier] = file }
  }

  public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let (continuation, file) = lock.withLock {
      (waiting.removeValue(forKey: task.taskIdentifier), files.removeValue(forKey: task.taskIdentifier))
    }
    // No continuation: the save that started this ended when iOS terminated the app.
    guard let continuation, error == nil, let file, let response = task.response else {
      if let file { try? FileManager.default.removeItem(at: file) }
      continuation?.resume(throwing: error ?? URLError(.cannotCreateFile))
      return
    }
    // Counted before the save resumes, so a wake-up cannot end ahead of the save.
    lock.withLock { processing += 1 }
    continuation.resume(returning: (file, response))
  }

  public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    lock.withLock { eventsFinished = true }
    completeIfIdle()
  }

  private func activeSession() -> URLSession {
    lock.withLock {
      if let session { return session }
      let configuration = URLSessionConfiguration.background(withIdentifier: Self.identifier)
      configuration.isDiscretionary = false
      // Signed media links last an hour, so retrying after that cannot succeed.
      configuration.timeoutIntervalForResource = 60 * 60
      let created = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
      session = created
      return created
    }
  }

  /// Lets iOS suspend the app again once a wake-up's events and saves are done.
  private func completeIfIdle() {
    let completions = lock.withLock { () -> [() -> Void] in
      guard eventsFinished, processing == 0, !systemCompletions.isEmpty else { return [] }
      eventsFinished = false
      defer { systemCompletions = [] }
      return systemCompletions
    }
    guard !completions.isEmpty else { return }
    DispatchQueue.main.async { completions.forEach { $0() } }
  }
}
