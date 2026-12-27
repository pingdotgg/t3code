public import Foundation

/// Downloads videos to save in a background session, which goes on while iOS suspends the app.
@MainActor
public final class T3MediaDownload: NSObject, URLSessionDownloadDelegate {
  public static let shared = T3MediaDownload()
  private static let identifier = "\(Bundle.main.bundleIdentifier ?? "T3UIKit").media-download"

  private lazy var session: URLSession = {
    let configuration = URLSessionConfiguration.background(withIdentifier: Self.identifier)
    // iOS retries a background download for a week, but signed media links last an hour.
    configuration.timeoutIntervalForResource = 60 * 60
    return URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
  }()
  private var downloads: [URLSessionTask: CheckedContinuation<(URL, URLResponse), Error>] = [:]
  /// Finished downloads whose caller has not called `endProcessing()` yet.
  private var processing = 0
  private var eventsFinished = false
  private var systemCompletions: [() -> Void] = []

  /// `AppDelegate` passes iOS's wake-ups here. Returns false for another session's events.
  public func handleEvents(for identifier: String, completionHandler: @escaping () -> Void) -> Bool {
    guard identifier == Self.identifier else { return false }
    eventsFinished = false
    systemCompletions.append(completionHandler)
    // After a relaunch this creates the session, which then delivers its events.
    _ = session
    return true
  }

  /// The file is the caller's to delete. Call `endProcessing()` once done with it.
  func download(_ url: URL) async throws -> (URL, URLResponse) {
    try await withCheckedThrowingContinuation { continuation in
      let task = session.downloadTask(with: url)
      downloads[task] = continuation
      task.resume()
    }
  }

  func endProcessing() {
    processing -= 1
    completeIfIdle()
  }

  public nonisolated func urlSession(
    _ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL
  ) {
    MainActor.assumeIsolated {
      // No continuation: iOS terminated the app that started this download.
      guard let response = downloadTask.response,
        let continuation = downloads.removeValue(forKey: downloadTask)
      else { return }
      continuation.resume(
        with: Result {
          // The system deletes `location` when this returns.
          let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
          try FileManager.default.moveItem(at: location, to: file)
          processing += 1
          return (file, response)
        })
    }
  }

  public nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    MainActor.assumeIsolated {
      downloads.removeValue(forKey: task)?.resume(throwing: error ?? URLError(.badServerResponse))
    }
  }

  public nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    MainActor.assumeIsolated {
      eventsFinished = true
      completeIfIdle()
    }
  }

  /// Lets iOS suspend the app again once a wake-up's events and saves are done.
  private func completeIfIdle() {
    guard processing == 0, eventsFinished else { return }
    eventsFinished = false
    let completions = systemCompletions
    systemCompletions = []
    completions.forEach { $0() }
  }
}
