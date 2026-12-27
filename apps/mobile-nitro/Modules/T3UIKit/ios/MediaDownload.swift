public import Foundation
import UIKit

/// Downloads videos to save. iOS cuts a normal download off soon after the app leaves the screen. A
/// background one goes on, but can be many times slower. So the normal one runs while the app is
/// open, the background one joins when it leaves, and the first to finish wins. Control Center or a
/// system prompt only looks like leaving, so the background one stops again after those.
@MainActor
public final class T3MediaDownload: NSObject, URLSessionDownloadDelegate {
  public static let shared = T3MediaDownload()
  private static let identifier = "\(Bundle.main.bundleIdentifier ?? "T3UIKit").media-download"

  private final class Save {
    let url: URL
    let continuation: CheckedContinuation<(URL, URLResponse), Error>
    var inApp: URLSessionDownloadTask?
    var inBackground: URLSessionDownloadTask?
    /// The app went to the background since `inApp` started, so iOS may have cut that off.
    var left = false

    init(url: URL, continuation: CheckedContinuation<(URL, URLResponse), Error>) {
      self.url = url
      self.continuation = continuation
    }
  }

  private lazy var inAppSession = URLSession(
    configuration: .default, delegate: self, delegateQueue: .main)
  private lazy var backgroundSession: URLSession = {
    let configuration = URLSessionConfiguration.background(withIdentifier: Self.identifier)
    // Signed media links last an hour, so retrying after that cannot succeed.
    configuration.timeoutIntervalForResource = 60 * 60
    return URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
  }()
  private var saves: [Save] = []
  /// Downloads handed to a save that has not called `endProcessing()` yet.
  private var processing = 0
  private var extraTime = UIBackgroundTaskIdentifier.invalid
  private var eventsFinished = false
  private var systemCompletions: [() -> Void] = []

  private override init() {
    super.init()
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(appLeaves), name: UIApplication.willResignActiveNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(appEnteredBackground),
      name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(
      self, selector: #selector(appReturned), name: UIApplication.didBecomeActiveNotification,
      object: nil)
  }

  /// `AppDelegate` passes iOS's wake-ups here. Returns false for another session's events.
  public func handleEvents(for identifier: String, completionHandler: @escaping () -> Void) -> Bool {
    guard identifier == Self.identifier else { return false }
    eventsFinished = false
    systemCompletions.append(completionHandler)
    // After a relaunch this creates the session, which then delivers its events.
    _ = backgroundSession
    return true
  }

  /// The file is the caller's to delete. Call `endProcessing()` once done with it.
  func download(_ url: URL) async throws -> (URL, URLResponse) {
    try await withCheckedThrowingContinuation { continuation in
      let save = Save(url: url, continuation: continuation)
      saves.append(save)
      startInApp(save)
      if UIApplication.shared.applicationState != .active { appLeaves() }
      if UIApplication.shared.applicationState == .background { appEnteredBackground() }
    }
  }

  func endProcessing() {
    processing -= 1
    completeIfIdle()
  }

  @objc private func appLeaves() {
    guard !saves.isEmpty else { return }
    for save in saves {
      // Started before the app is gone: iOS can hold back a download that starts after that.
      if save.inBackground == nil { save.inBackground = start(save.url, in: backgroundSession) }
    }
    guard extraTime == .invalid else { return }
    // About 30 seconds, in which the normal download can still finish most videos.
    extraTime = UIApplication.shared.beginBackgroundTask { [self] in
      // iOS suspends the app next, which breaks these off. `appReturned` starts them again.
      for save in saves {
        save.inApp?.cancel()
        save.inApp = nil
      }
      endExtraTime()
    }
  }

  @objc private func appEnteredBackground() {
    for save in saves { save.left = true }
  }

  @objc private func appReturned() {
    endExtraTime()
    for save in saves {
      if save.inApp == nil {
        startInApp(save)
      } else if !save.left {
        save.inBackground?.cancel()
        save.inBackground = nil
      }
    }
  }

  private func startInApp(_ save: Save) {
    save.left = false
    save.inApp = start(save.url, in: inAppSession)
  }

  private func start(_ url: URL, in session: URLSession) -> URLSessionDownloadTask {
    let task = session.downloadTask(with: url)
    task.resume()
    return task
  }

  public nonisolated func urlSession(
    _ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL
  ) {
    MainActor.assumeIsolated {
      guard let response = downloadTask.response as? HTTPURLResponse else { return }
      finish(downloadTask, succeeded: (200...299).contains(response.statusCode)) {
        // The system deletes `location` when this returns.
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.moveItem(at: location, to: file)
        processing += 1
        return (file, response)
      }
    }
  }

  public nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    MainActor.assumeIsolated {
      finish(task, succeeded: false) { throw error ?? URLError(.badServerResponse) }
    }
  }

  public nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    MainActor.assumeIsolated {
      eventsFinished = true
      completeIfIdle()
    }
  }

  /// Ends the save with `result`. A failure only ends it with the app open and nothing else running.
  private func finish(
    _ task: URLSessionTask, succeeded: Bool, with result: () throws -> (URL, URLResponse)
  ) {
    // No save: it ended already, or iOS terminated the app that started it.
    guard let save = saves.first(where: { $0.inApp === task || $0.inBackground === task }) else {
      return
    }
    if save.inApp === task { save.inApp = nil } else { save.inBackground = nil }
    if !succeeded {
      // Away from the screen, the save goes on when the app returns.
      guard UIApplication.shared.applicationState == .active else { return }
      // iOS may report a download it cut off only after the app is back.
      if save.left, save.inApp == nil { return startInApp(save) }
      guard save.inApp == nil, save.inBackground == nil else { return }
    }
    saves.removeAll { $0 === save }
    save.inApp?.cancel()
    save.inBackground?.cancel()
    save.continuation.resume(with: Result(catching: result))
    completeIfIdle()
  }

  private func endExtraTime() {
    guard extraTime != .invalid else { return }
    UIApplication.shared.endBackgroundTask(extraTime)
    extraTime = .invalid
  }

  /// Lets iOS suspend the app again once a wake-up's events and saves are done.
  private func completeIfIdle() {
    guard processing == 0 else { return }
    if saves.isEmpty { endExtraTime() }
    guard eventsFinished, !systemCompletions.isEmpty else { return }
    eventsFinished = false
    let completions = systemCompletions
    systemCompletions = []
    completions.forEach { $0() }
  }
}
