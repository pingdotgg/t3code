import ExpoModulesCore
import Foundation
import UIKit

struct T3PrefetchedResponse {
  let status: Int
  let body: String
  let contentType: String

  var record: [String: Any] { ["status": status, "body": body, "contentType": contentType] }
}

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
    var response: T3PrefetchedResponse?
    var waiters: [(T3PrefetchedResponse?) -> Void] = []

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
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: configuration)
  }()

  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

  func start() {
    let started = lock.withLock { () -> [(String, Entry)] in
      guard startedAt == nil else { return [] }
      let startedAt = now
      self.startedAt = startedAt
      let urls = UserDefaults.standard.stringArray(forKey: Self.urlsKey) ?? []
      // This launch records its own list.
      UserDefaults.standard.removeObject(forKey: Self.urlsKey)
      return urls.prefix(Self.maxUrls).map { url in
        let entry = Entry(startedAt: startedAt)
        entries[url] = entry
        return (url, entry)
      }
    }
    T3EarlySockets.shared.start()
    for (url, entry) in started {
      fetch(url, entry)
    }
  }

  func takeIfReady(url: String) -> T3PrefetchedResponse? {
    remember(url)
    return lock.withLock {
      guard let entry = entries[url] else { return nil }
      if now - entry.startedAt > Self.responseTtl {
        entries[url] = nil
        return nil
      }
      guard entry.done else { return nil }
      entries[url] = nil
      return entry.response
    }
  }

  func take(url: String) async -> T3PrefetchedResponse? {
    await withCheckedContinuation { continuation in
      let ready = lock.withLock { () -> T3PrefetchedResponse?? in
        guard let entry = entries.removeValue(forKey: url), now - entry.startedAt <= Self.responseTtl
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
      guard let startedAt, now - startedAt < Self.rememberWindow,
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
    session.dataTask(with: requestUrl) { [weak self] data, response, _ in
      let result = (response as? HTTPURLResponse).map { http in
        T3PrefetchedResponse(
          status: http.statusCode,
          body: String(decoding: data ?? Data(), as: UTF8.self),
          contentType: http.value(forHTTPHeaderField: "Content-Type") ?? "application/json"
        )
      }
      self?.finish(entry, result)
      if result?.status == 200, let data {
        T3EarlySockets.shared.hostAnswered(requestUrl, descriptor: data)
      }
    }.resume()
  }

  private func finish(_ entry: Entry, _ response: T3PrefetchedResponse?) {
    let waiters = lock.withLock { () -> [(T3PrefetchedResponse?) -> Void] in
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
