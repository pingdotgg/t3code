import ExpoModulesCore
import Foundation
import UIKit

/// Caches protected-data readiness from UIKit callbacks so JS can read it synchronously without
/// a main-actor round-trip or deadlocking on main.sync.
final class T3LaunchState: @unchecked Sendable {
  static let shared = T3LaunchState()

  private let lock = NSLock()
  private var protectedDataAvailable: Bool?
  private var observers: [NSObjectProtocol] = []

  @MainActor
  func applicationDidFinishLaunching(_ application: UIApplication) {
    setProtectedDataAvailable(application.isProtectedDataAvailable)
    let center = NotificationCenter.default
    let installed = lock.withLock { !observers.isEmpty }
    guard !installed else { return }
    let becameAvailable = center.addObserver(
      forName: UIApplication.protectedDataDidBecomeAvailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.setProtectedDataAvailable(true)
    }
    let willBecomeUnavailable = center.addObserver(
      forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.setProtectedDataAvailable(false)
    }
    lock.withLock { observers = [becameAvailable, willBecomeUnavailable] }
  }

  func setProtectedDataAvailable(_ available: Bool) {
    lock.withLock { protectedDataAvailable = available }
  }

  /// Off the main thread this answers from the cache, or false before the first UIKit callback.
  func isProtectedDataAvailableSync() -> Bool {
    if Thread.isMainThread {
      let available = MainActor.assumeIsolated { UIApplication.shared.isProtectedDataAvailable }
      setProtectedDataAvailable(available)
      return available
    }
    return lock.withLock { protectedDataAvailable } ?? false
  }
}

public final class T3LaunchStateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    T3LaunchState.shared.applicationDidFinishLaunching(application)
    return true
  }

  public func applicationDidBecomeActive(_ application: UIApplication) {
    T3LaunchState.shared.setProtectedDataAvailable(application.isProtectedDataAvailable)
  }
}
