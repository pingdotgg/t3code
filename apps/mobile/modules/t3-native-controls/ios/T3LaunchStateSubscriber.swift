import ExpoModulesCore
import Foundation
import UIKit

/// Caches cold-launch URL and protected-data readiness from UIKit lifecycle callbacks so JS can
/// read both synchronously without an async main-actor round-trip or deadlocking on main.sync.
final class T3LaunchState: @unchecked Sendable {
  static let shared = T3LaunchState()

  private let lock = NSLock()
  private var protectedDataAvailable: Bool?
  private var observers: [NSObjectProtocol] = []
  private var initialLaunchURL: URL?
  private var didReadLaunchURL = false

  @MainActor
  func applicationDidFinishLaunching(
    _ application: UIApplication,
    launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) {
    let available = application.isProtectedDataAvailable
    let launchURL = Self.extractLaunchURL(from: launchOptions)
    let needsObservers = lock.withLock { () -> Bool in
      protectedDataAvailable = available
      if initialLaunchURL == nil, !didReadLaunchURL, let launchURL {
        initialLaunchURL = launchURL
      }
      return observers.isEmpty
    }
    if needsObservers {
      installObservers()
    }
  }

  @MainActor
  func updateProtectedDataAvailable(_ available: Bool) {
    lock.withLock {
      protectedDataAvailable = available
    }
  }

  func recordLaunchURLIfUnset(_ url: URL) {
    lock.withLock {
      guard initialLaunchURL == nil, !didReadLaunchURL else { return }
      initialLaunchURL = url
    }
  }

  func launchURLNow() -> String? {
    lock.withLock {
      didReadLaunchURL = true
      return initialLaunchURL?.absoluteString
    }
  }

  func isProtectedDataAvailableSync() -> Bool {
    if Thread.isMainThread {
      let available = MainActor.assumeIsolated {
        UIApplication.shared.isProtectedDataAvailable
      }
      lock.withLock {
        protectedDataAvailable = available
      }
      return available
    }
    if let cached = lock.withLock({ protectedDataAvailable }) {
      return cached
    }
    Task { @MainActor in
      self.updateProtectedDataAvailable(UIApplication.shared.isProtectedDataAvailable)
    }
    return false
  }

  @MainActor
  private func installObservers() {
    let center = NotificationCenter.default
    let becameAvailable = center.addObserver(
      forName: UIApplication.protectedDataDidBecomeAvailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.lock.withLock {
        self.protectedDataAvailable = true
      }
    }
    let willBecomeUnavailable = center.addObserver(
      forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.lock.withLock {
        self.protectedDataAvailable = false
      }
    }
    lock.withLock {
      if observers.isEmpty {
        observers = [becameAvailable, willBecomeUnavailable]
      } else {
        center.removeObserver(becameAvailable)
        center.removeObserver(willBecomeUnavailable)
      }
    }
  }

  private static func extractLaunchURL(from launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> URL? {
    if let url = launchOptions?[.url] as? URL {
      return url
    }
    guard
      let activityDictionary = launchOptions?[.userActivityDictionary] as? [String: Any],
      let activity = activityDictionary["UIApplicationLaunchOptionsUserActivityKey"] as? NSUserActivity,
      activity.activityType == NSUserActivityTypeBrowsingWeb
    else {
      return nil
    }
    return activity.webpageURL
  }
}

public final class T3LaunchStateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    T3LaunchState.shared.applicationDidFinishLaunching(application, launchOptions: launchOptions)
    return true
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    T3LaunchState.shared.updateProtectedDataAvailable(application.isProtectedDataAvailable)
  }

  public func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    T3LaunchState.shared.recordLaunchURLIfUnset(url)
    return false
  }

  public func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([any UIUserActivityRestoring]?) -> Void
  ) -> Bool {
    if userActivity.activityType == NSUserActivityTypeBrowsingWeb, let webpageURL = userActivity.webpageURL {
      T3LaunchState.shared.recordLaunchURLIfUnset(webpageURL)
    }
    return false
  }
}
