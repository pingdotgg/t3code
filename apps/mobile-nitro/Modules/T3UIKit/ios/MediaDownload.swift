public import UIKit

/// Downloads videos to save in a background session, which goes on while iOS suspends the app.
@MainActor
public final class T3MediaDownload: NSObject, URLSessionDownloadDelegate {
  public static let shared = T3MediaDownload()
  private static let identifier = "\(Bundle.main.bundleIdentifier ?? "T3UIKit").media-download"
  /// A background session waits days for a connection and has no limit between data arrivals.
  /// No progress for this long while the app is in front cancels the transfer instead: the
  /// default request timeout, which the foreground download had.
  private static let stallLimit: TimeInterval = 60

  private struct Download {
    let continuation: CheckedContinuation<(URL, URLResponse), any Error>
    var progressedAt: TimeInterval
  }

  private lazy var session = URLSession(
    configuration: .background(withIdentifier: Self.identifier), delegate: self,
    delegateQueue: .main)
  private var downloads: [URLSessionTask: Download] = [:]
  private var stallTimer: Timer?
  /// Finished downloads whose caller has not called `endProcessing()` yet.
  private var processing = 0
  private var eventsFinished = false
  private var systemCompletions: [() -> Void] = []

  private override init() {
    super.init()
    NotificationCenter.default.addObserver(
      self, selector: #selector(appBecameActive),
      name: UIApplication.didBecomeActiveNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(appResignedActive),
      name: UIApplication.willResignActiveNotification, object: nil)
  }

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
      downloads[task] = Download(
        continuation: continuation, progressedAt: ProcessInfo.processInfo.systemUptime)
      task.resume()
      if stallTimer == nil { watchForStalls() }
    }
  }

  func endProcessing() {
    processing -= 1
    completeIfIdle()
  }

  @objc private func appBecameActive() {
    let now = ProcessInfo.processInfo.systemUptime
    for task in downloads.keys { downloads[task]?.progressedAt = now }
    watchForStalls()
  }

  @objc private func appResignedActive() {
    stallTimer?.invalidate()
    stallTimer = nil
  }

  /// One timer for the download that has waited longest; it fails that one or waits again.
  private func watchForStalls() {
    stallTimer?.invalidate()
    stallTimer = nil
    guard UIApplication.shared.applicationState == .active else { return }
    let now = ProcessInfo.processInfo.systemUptime
    for (task, download) in downloads where now - download.progressedAt >= Self.stallLimit {
      downloads[task] = nil
      task.cancel()
      download.continuation.resume(throwing: URLError(.timedOut))
    }
    guard let oldest = downloads.values.map(\.progressedAt).min() else { return }
    stallTimer = Timer.scheduledTimer(
      withTimeInterval: oldest + Self.stallLimit - now, repeats: false
    ) { _ in
      MainActor.assumeIsolated { T3MediaDownload.shared.watchForStalls() }
    }
  }

  public nonisolated func urlSession(
    _ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64
  ) {
    MainActor.assumeIsolated {
      downloads[downloadTask]?.progressedAt = ProcessInfo.processInfo.systemUptime
    }
  }

  public nonisolated func urlSession(
    _ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL
  ) {
    MainActor.assumeIsolated {
      // No entry: iOS terminated the app that started this download, or it was cancelled as stalled.
      guard let response = downloadTask.response,
        let download = downloads.removeValue(forKey: downloadTask)
      else { return }
      download.continuation.resume(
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
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?
  ) {
    MainActor.assumeIsolated {
      downloads.removeValue(forKey: task)?.continuation.resume(
        throwing: error ?? URLError(.badServerResponse))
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
