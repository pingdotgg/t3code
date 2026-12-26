import ExpoModulesCore
import Foundation
import UIKit

/// Fetches `/.well-known/t3/environment` while the app starts, for the descriptor URLs JS asked
/// for early in the last launch, so JS does not wait a round trip for them. The URLs hold no
/// secret, and an environment JS stops asking for drops out after one launch.
final class T3StartupPrefetch {
  static let shared = T3StartupPrefetch()

  private static let urlsKey = "t3.startupPrefetch.descriptorUrls"
  private static let maxUrls = 4
  private static let responseTtl: TimeInterval = 5
  private static let rememberWindow: TimeInterval = 10

  private final class Entry {
    let startedAt: TimeInterval
    var done = false
    var response: String?
    var waiters: [(String?) -> Void] = []

    init(startedAt: TimeInterval) {
      self.startedAt = startedAt
    }
  }

  private let lock = NSLock()
  private var startedAt: TimeInterval?
  private var entries: [String: Entry] = [:]
  private var requested: [String] = []
  private let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 3
    configuration.timeoutIntervalForResource = 5
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: configuration)
  }()

  /// Keeps counting while the device sleeps, which `systemUptime` does not.
  static var now: TimeInterval { TimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC)) / 1_000_000_000 }

  func start() {
    let started = lock.withLock { () -> [(String, Entry)] in
      guard startedAt == nil else { return [] }
      let startedAt = Self.now
      self.startedAt = startedAt
      let saved = UserDefaults.standard.stringArray(forKey: Self.urlsKey) ?? []
      // This launch records its own list.
      UserDefaults.standard.removeObject(forKey: Self.urlsKey)
      // Early sockets wait for these too, on addresses whose answers JS reads for itself.
      return Set(saved + T3EarlySockets.shared.start()).map { url in
        let entry = Entry(startedAt: startedAt)
        entries[url] = entry
        return (url, entry)
      }
    }
    for (url, entry) in started {
      fetch(url, entry)
    }
  }

  func takeIfReady(url: String) -> String? {
    remember(url)
    return lock.withLock {
      guard let entry = entries[url] else { return nil }
      if Self.now - entry.startedAt > Self.responseTtl {
        entries[url] = nil
        return nil
      }
      guard entry.done else { return nil }
      entries[url] = nil
      return entry.response
    }
  }

  func take(url: String) async -> String? {
    await withCheckedContinuation { continuation in
      let ready = lock.withLock { () -> String?? in
        guard let entry = entries.removeValue(forKey: url), Self.now - entry.startedAt <= Self.responseTtl
        else { return .some(nil) }
        if entry.done { return .some(entry.response) }
        // The request's own timeout finishes the entry.
        entry.waiters.append { continuation.resume(returning: $0) }
        return .none
      }
      if case let .some(response) = ready {
        continuation.resume(returning: response)
      }
    }
  }

  private func remember(_ url: String) {
    lock.withLock {
      // JS runs first only in a background launch, and has connected by the time a scene does.
      let startedAt = self.startedAt ?? Self.now
      self.startedAt = startedAt
      guard Self.now - startedAt < Self.rememberWindow,
        url.hasPrefix("http://") || url.hasPrefix("https://"),
        requested.count < Self.maxUrls, !requested.contains(url)
      else { return }
      requested.append(url)
      UserDefaults.standard.set(requested, forKey: Self.urlsKey)
    }
  }

  private func fetch(_ url: String, _ entry: Entry) {
    guard let requestUrl = URL(string: url) else {
      finish(entry, nil)
      return
    }
    session.dataTask(with: requestUrl) { [weak self] data, response, error in
      // JS asks again after any failure. URLSession follows redirects, and an answer from another
      // address says nothing about the host the token would go to.
      guard error == nil, let data, let response = response as? HTTPURLResponse,
        response.statusCode == 200, response.url == requestUrl
      else {
        self?.finish(entry, nil)
        return
      }
      self?.finish(entry, String(decoding: data, as: UTF8.self))
      T3EarlySockets.shared.hostAnswered(requestUrl, descriptor: data)
    }.resume()
  }

  private func finish(_ entry: Entry, _ response: String?) {
    let waiters = lock.withLock { () -> [(String?) -> Void] in
      entry.done = true
      entry.response = response
      defer { entry.waiters = [] }
      return entry.waiters
    }
    for waiter in waiters {
      waiter(response)
    }
  }
}

public final class T3StartupPrefetchSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // The app is still in the background state here. A launch into the background, such as for a
    // notification, connects no scene, so it sends nothing.
    _ = NotificationCenter.default.addObserver(
      forName: UIScene.willConnectNotification, object: nil, queue: nil
    ) { _ in
      T3StartupPrefetch.shared.start()
    }
    return true
  }
}
